# Independent acceptance

Use **Independent** to check how a customized harness performs on inputs that the author did not use for development. Use **Specified** to check only the cases you supply. Trials, repairs and component comparisons also have their own [decision rules](README.md#what-a-run-means). These other modes skip the independent acceptance session.

Suppose the goal is to route orders and preserve their input order. A single order can establish the correct route. To test ordering, the reviewer needs several orders in a distinctive sequence. Console can show separate findings for both conditions under the same user request. A routing error on the batch leaves a valid ordering result intact.

## Reading a decision

The main agent selects the version to **test**. The evaluator can propose which version to use. The service checks which choices the evidence supports. Choosing which version to use in a project remains a [separate user action](PROCESS.md#select-or-install-a-version).

| Question | Fields in the run report | How to interpret them |
| --- | --- | --- |
| Does each version meet the requirements? | `assessment.fulfillment` for the version tested, `assessment.baseline` for the starting version | `met` applies to the measured scope. A confirmed violation gives `unmet` even if other checks are missing. `unverified` means the evidence is insufficient. `notAssessed` applies to trials and standalone component comparisons. |
| Did anything improve? | `assessment.comparison`, `gains`, `losses`, `independentGains` and `efficiency` | Compare the same checks on matched inputs. Keep observed improvements, regressions and [efficiency targets](CONTRASTS.md#comparing-answer-costs) separate. |
| Which version does the service suggest? | `decision` and `conclusion` | `adopt` recommends the tested candidate. `keep` recommends the verified starting version. `alternatives` leaves a choice between supported options. `no_selection` means no version is recommended. |
| What happens next? | `nextAction` during work, `assessment.next` with the result | Each action names its owner and reason. A run can finish with unresolved checks. Read `assessment.gaps` for known failures and missing evidence. |

For example, both versions might pass a public trial while only the candidate was tested on fresh orders. The candidate can meet all its requirements. The public tie alone cannot establish that the starting version would also work on fresh orders. If both versions pass the independent checks and there is no other demonstrated benefit, keeping the starting version can be justified.

The [delivery report](DELIVERY.md) separately records installation, tool checks, replay and removal. A failed installation can delay a download while preserving the recommendation. A confirmed incorrect answer after reinstall can withdraw a recommendation to use that package. A downloadable ZIP can accompany `keep` or `no_selection`. Older records may contain `recommend` or `review` and may lack per-version findings.

## What the comparison measures

When the service designs the public trial, the designer proposes an evaluation protocol. It identifies passages in the goal or user reference and explains which information an ordinary request supplies. The service saves the original passages, assigns rule IDs and labels the scenario as inferred when the designer has no valid citation for it. Check that assumption before interpreting a gain.

For example, include the same rate table in both requests to test fee calculation from supplied rules. To test whether the installed component carries an internal rate policy, give each version the ordinary order alone. A successful answer in the second experiment shows that the version handled that particular order under those conditions.

For a paired check, both versions receive the same task prompt, inputs and requested output paths. The service keeps the grading criteria, expected outputs and grader controls out of the answering harness's task materials. A user can supply a prompt and ask the service to derive the expectation separately.

The author can [save a candidate before preparing a trial](DIAGNOSIS.md#choosing-what-to-run). A draft alone supplies no evidence. **Independent** and **Repair** require a starting trial. In **Specified** or **Trial**, the author may skip the starting answer for the first public case. A valid result for the selected version can then stand on its own, with no gain or loss recorded for that case.

## Who does what

| Participant | Responsibilities | Information available |
| --- | --- | --- |
| Main Pi session | Develop plugins, run public trials, select a version and respond to verified failures | User goal, reference, public results and a restricted revision notice |
| Acceptance Pi session | Interpret the requirements, choose checks, resolve gaps and propose a version | Private workspace, goal, references and, after selection, the locked version and its observations |
| Task and grading sessions | Design cases, derive answers, review tasks, grade anonymous answers or resolve disputes | Material for the assigned step. A case reviewer sees the proposal. A blind derivation starts without the proposed answer. |
| Answering harness | Perform the assigned task with the selected components | Prompt, supplied files and required output paths |
| Service | Lock versions, run checks, retain evidence and check the proposal against the measurements | Run records and installation state |

The Pi sessions can use the same customization model. Isolation limits information sharing. Separate sessions can still repeat the same mistake.

## When the evaluator runs

1. Preparing the first planned public case starts independent preparation in the background. The author can also request it with `prepare_acceptance`. The evaluator can research the subject, prepare methods, register conditions and lock the independent plan. The author receives preparation status. The evaluator cannot inspect a candidate during this step.
2. The author selects a version with `finish` after checking the first public case and any other public cases supplied by the user. Candidate 0 selects the starting version. The service waits for any preparation. It requests preparation for user-supplied private cases so the reviewer can identify which conditions they exercise.
3. The evaluator can delegate task design, supply a fixed input for separate answer derivation, or submit a complete case with its expectation. An independent case review checks the task against the registered behavior conditions, including applicable constraints outside the proposed focus. The service validates the scoring plan and any required control cases before accepting the proposed method.
4. The evaluator reviews results, checks gaps and resolves disputes. It can save opinions with `record_assessment` as it works. A failed tool call or a rejected grading program provides no evidence that the candidate failed.
5. The evaluator normally submits an opinion for every condition with `submit_assessment`. A diagnostic plan permits `returnForRevision` for a supported, repairable failure. A final plan seals the results against feedback to the author. Outstanding questions for the user take priority. Unassessed conditions remain deferred in the review history and earn no credit.
6. When a revision is approved, the main agent receives the affected wording from the goal or an authorized passage of the user's reference, plus a predefined issue category. Private inputs, answer keys and free-form explanations stay with the evaluator. The service checks past handoffs in this project to avoid sending the same observation again. Rewording the comment or assigning a different evidence number adds no new observation.

SQLite retains the private workspace between calls. Conditions, methods, notes and checked sources survive a revision within this run. A new candidate needs its own measurements and opinions. Earlier private inputs can serve as regression cases. A repeat failure can refute a condition, while independent credit requires new material.

Reselecting a reviewed candidate restores its released measurements and case links. The archived round keeps its original findings. Private inputs that informed the author’s selection count only as regressions, including inputs from the version selected again. The current comparison lists those one-based round numbers in `usedInReview`. An old failure can still refute a claim. The service reopens a pass that lost its independent support, and consumes a revision request once. Deferred checks, additional regressions and changes to citations or research records can also reopen conditions.

The service tracks each user-supplied case across revisions. Completing one case leaves the others eligible for review. An unopened answer stays in the original review. The service excludes that task from automatic regression and component comparisons and records the previous execution when checking independence. A user case that remains sealed or was withdrawn stays unresolved.

## Planning independent cases

The initial `plan_cases` or preparation-only `submit_assessment` can include a top-level `basis` alongside `plan`. The service records the registered condition IDs, time and purpose. The default `final` purpose closes feedback. Use `"basis": {"purpose": "diagnostic"}` to diagnose private failures before final review. Diagnostic results alone cannot support a recommendation or an independent gain. Each run can use one diagnostic round before final verification. Omit `proposal` in that round.

- When the evaluator identifies a repairable failure, it can request a revision. The author can revise the candidate and select a version for final verification.
- When the diagnostic behavior checks pass, all applicable requirements are verified and no cases or reviews remain pending, the service archives the diagnostic round and starts final verification on the same version.

In either case, final verification uses the locked requirements and fresh material. Previously measured diagnostic cases serve as regression checks.

For example, if the team ran three versions on a set of orders and picked the only one that routed all orders correctly, those orders influenced the choice. Even if the author never saw the orders, they can now establish regressions only. Use different orders to test the chosen version. If no eligible inputs remain, record that limitation.

When the user explicitly requires an improvement over the starting version, supply the behavior condition IDs in `basis.improvementIds` before seeing answers. Each listed condition needs its own paired improvement. If the user requests better handling of both returns and exchanges, bind both conditions even if they cite one sentence. Correcting a return while continuing to handle exchanges correctly establishes improvement on returns alone.

An absolute goal such as “preserve order” belongs in `add_conditions`. “You may keep the starting version” gives permission. Neither statement requires a gain. The service derives the output lists `basis.objectives` and `basis.tradeoffs` from bound conditions and metrics. Free-form quotes in either input field are rejected before lock so the reviewer can correct the plan. The service rejects changes to this basis after planning. A stated preference does not relax a required check. Missing measurements, contradictory grades, failed repeats and observed regressions remain visible. The service applies no inferred numerical tolerance. For an explicit target or allowance on mean answer duration or mean model request count, register `basis.efficiency` with the initial plan. See [comparing answer costs](CONTRASTS.md#comparing-answer-costs).

In **Independent** mode the evaluator uses `add_conditions` to register requirements, then plans fresh inputs for the behavior conditions. A run that only checks artifacts or recorded actions can use direct inspections. A run reusing a fixed installation can have an independent plan without a new [public trial plan](DIAGNOSIS.md#planning-public-trials). Older runs can lack either record.

Use `plan_cases` with `plan`, or supply the same `plan` object alongside `summary` in `submit_assessment` during preparation. Include every registered behavior condition in at least one group. Explain the number of different inputs for each capability, including any user limits. Consider ordinary work, counterexamples that separate plausible implementations, exploratory combinations and whether the procedure activates under realistic wording. Choose the mix for the task before observing results. There is no fixed number per category.

Suppose `C1` covers routing priority and `C2` requires preserving input order. This example plans two new batches because sorting by identifier and grouping by route can cause different ordering errors. The plan calls for two independent observations of each rule.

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

The evaluator can [check a reference program](SCORING.md#reuse-private-programs-across-cases) during preparation. The service binds that calculation to the requirements revision and supplied materials. After selection it checks the private cases against the final public inputs and earlier use. A successful reference calculation gives no credit to the selected version.

The service saves each completed review separately. If the second input still needs review, `acceptance_state.pendingReviews` includes `2`. The evaluator can call `review_reserved` with `{"index": 2}` to continue without asking the author to select a version again. The index refers to the user's original list. A pending review blocks a positive independent decision even if all graded cases passed.

After selection, call `run_case` for each new input the evaluator needs to create. Use the returned group ID and the one-based `sample` within that group. A group with `count: 1` can omit `sample`. List the behaviors the input can verify. Include all group IDs when the plan requires them together. For the example without reserved inputs, the first call could delegate input design and answer derivation.

```json
{
  "planId": "V1",
  "sample": 1,
  "conditionIds": ["C1", "C2"],
  "purpose": "Use distinct, nonmonotonic order IDs with a mixture of single and competing flags."
}
```

For the second input, use `sample: 2` with a different purpose, such as interleaving orders across routes. A same-input repeat cannot fill this position. In `acceptance_state`, check `pendingSamples` for the next input in each unfinished group and `unplannedConditions` for behavior conditions still missing from the plan.

Each planned position needs evidence for its own conditions. With separate checks, a batch can establish routing priority even if it leaves order untested. Keep that observation and use `replacementReason` to supply a different batch for the same position, naming only the missing condition. The second batch cannot count again toward the next position. Every measurement, including a failure, stays in the record. A complete position cannot be replaced to obtain a better grade.

Set `together: true` on a group when the interaction matters, such as preserving order *while* multiple routes compete for the same request. One independent input must then demonstrate all group conditions. Review can still credit individual requirements even when the interaction is untested.

When registering a behavior, choose `verification` according to what the user needs.

| Mode | Evidence needed |
| --- | --- |
| `scenario` (default) | Fresh material supporting this behavior, checked on the required versions. |
| `fixed` | A checked property of the actual delivery on a fresh input. Link the output to a verified criterion or file check. A repeated instruction alone supplies no evidence. |
| `stability` | Plan extra answers with `repeats`. Review the initial answer and each separate attempt on that input. |

Review lists known coverage gaps in `missingIndependentFor`. The default executes a useful partial case unless joint coverage is required. If no intended condition qualifies or a joint check is incomplete, edit with `update_case` or explicitly set `executeWhenReady: true` for a diagnostic run. Use `executeWhenReady: false` to stop after review. Reusing the same request ID retrieves the prior response. A changed request needs a fresh ID.

Use `acceptance_state.pendingSamples` to find the next position and its `missingConditionIds`. Check `repeatReadings` for the comparison number, extra answer number and affected conditions. To investigate variation after an answer, call `repeat_case` with `comparison`, a `reason` and a cumulative `total` of extra answers. Replaying the request resumes unfinished work and never lowers the original count. `inspect_execution` accepts a one-based `repeat` to inspect one of these answers. Extra answers count toward observed stability only. They cannot fill new input positions.

A verified failed repeat blocks approval of that version even when the input did not earn full coverage or a later input passed. An itemized failure appears in `failedFor`. An undiagnosed whole-answer failure leaves the affected items unverified. Conflicting grades for identical evidence require review. Withdrawing a criterion excludes its results without erasing the unaffected checks.

When a new condition or observation exposes a gap, call `plan_cases` with one `addition` containing the group fields and a `reason` for the extra work. The initial groups remain fixed even when the first answers all pass. Use `method: "selected"` when only the chosen version’s behavior matters. That case supplies no evidence of a gain or loss against another version. If the public trial was a tie and the user wants an improvement, the evaluator can add a `paired` group to check both versions on the same fresh inputs.

### Resuming or revising a run

[Resuming the same run](RECOVERY.md#resuming-independent-acceptance) restores the selected version and saved checks. If a complete answer arrived after a pause, the service can verify it against the original task, side, execution environment, installed components and answer digest before using it. Files recovered from an incomplete response remain unconfirmed and receive no grade. An unresolved request may need a new call.

When user instructions change, a new revision can reuse a unique matching public answer from its direct parent in the same project. The visible task, side, execution environment and installed components must match. The service applies the new grading rules. A requirement to measure an execution trace, an explicit component comparison or a reinstall requires fresh execution. Private answers stay out of public trials.

## Evidence and decisions

Each acceptance condition quotes a user requirement and describes the result and the proposed check. By default, `add_conditions` takes the quote from the goal. If the goal says “Apply the attached routing policy”, the reviewer can register each applicable rule separately with `source: "reference"`. Put the exact rule in `requirement` and quote the instruction from the goal in `authorityQuote`. The service verifies both passages against the original user material. The reviewer independently decides which rules the instruction covers. An ambiguous instruction may need clarification.

Ordinary references and research can help explain a rule or calculate an answer. Citing a passage during trial design gives it no authority over acceptance.

Within a project, `requirementId` links the same exact passage from the same source across versions. Editing the quoted text creates a new ID. A change in the surrounding goal, or in the reference or authorization for a reference rule, changes `requirementVersion` even if the quoted passage stays the same. Local labels such as `R1` and `C1` apply only to their own protocol and workspace. Earlier records keep their original labels and results.

### Interpreting the request

First separate obligations, preferences and permissions. For example, “Preserve leading zeros. Reuse the existing parser if practical. You may write a script” contains three different instructions.

| `add_conditions` scope | What the evaluator records |
| --- | --- |
| `required` (default) | “Preserve leading zeros.” Give the condition a `kind` and a `method` that can establish or refute it. |
| `preference` | “Reuse the existing parser if practical.” This can inform the choice between satisfactory versions. |
| `permission` | “You may write a script.” The author has discretion to use one. |
| `context` | Background such as which team uses the report. |
| `diagnostic` | The evaluator's own suggestion, such as testing a lookup script. This stays private. |

For every entry, quote the relevant user material in `requirement` and explain the interpretation in `description`. Only required conditions receive condition IDs, need verification or can trigger a revision. Keep a conditional obligation required and quote the limiting text in `applicability`. The service checks the quotation against the user's material. The evaluator is responsible for its interpretation. A missing tool cannot relax an obligation. Registered applicability stays fixed throughout this assessment.

### Choosing a check

Before measuring, inspect `capabilities` and each condition's `preflight` in `acceptance_state`. They describe observable facts, available tools and limits. During preparation the version stays hidden and its inventory remains pending. A preflight provides no acceptance credit.

| Condition | Supporting evidence | What to check |
| --- | --- | --- |
| Behavior | A reviewed comparison from `run_case` or a supplied case | Check the applicable findings and which inputs qualify as independent for this condition. |
| Component or script | `inspect_component` reads the selected inventory, files or a comparison with an original. `probe_script` exercises a bundled script offline. | Reading an original alone leaves the delivered component unchecked. A successful offline script run says nothing about its use during an answer. |
| Retained source | `inspect_citation` reads original material and recorded citations. The inventory contains the selected citation list. `check_evidence` verifies private research material. | Inspect the delivered citation when the user requires attribution. A privately located source alone establishes only what that source says. |
| Research during customization | `inspect_research` retrieves actual author activity. Pass `catalog: true` for successful plugin reads. | A download proves retrieval and a read proves access. Whether the author followed the material requires separate evidence. |
| Answer execution | `inspect_execution` retrieves the selected answer, delivered files, component reads and execution records. | A generic command name can leave the exact invocation uncertain. |

An observation can support several relevant conditions. The service checks the version, links and observed subject. For example, a citation cannot approve a script or justify sending it back for repair. Reading a file yields an observation. The evaluator must explain how its contents support the opinion. A request to consult a source and retain a citation needs separate research and source conditions even if both quote the same sentence.

For an `artifact` condition, decide which files the requirement governs before inspecting results. Set `artifactScope` accordingly.

| `artifactScope` | Check |
| --- | --- |
| `required` | The user requires a deliverable. A confirmed empty inventory fails this requirement. |
| `new` | Check additions and changes in this run. An inventory confirming there were none can establish `not_applicable`. |
| `delivered` | Check the components actually installed, including reused ones. A verified empty inventory can establish `not_applicable` when the user allows an installation with no components. |
| `implementation` | Inspect the relevant component implementation. An empty inventory leaves that implementation check unresolved. |
| `internal` | The requested inspection concerns harness internals or temporary programs. Their full source is unavailable to the evaluator. Keep the limitation explicit. |

Associate `inspect_component` with the relevant `conditionIds`. An unknown inventory never proves absence. Inspecting a candidate's files cannot establish that the starting version meets the same requirement. `not_applicable` adds no pass and no gap. If every condition is inapplicable, there is no basis for declaring the version satisfactory.

For example, changing customer IDs and checking the output can demonstrate that a parser worked on those new inputs. Inspecting the deployed parser can establish a claim about its code. Neither observation establishes what an unrecorded temporary program contained.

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

For each covered requirement, the private reviewer records an `origins` entry. The service verifies one-based line numbers against the current `prompt` or `inputs/<path>`, stores a digest of the selected records and checks earlier tasks for the same records in any order, preserving multiplicity. A one-line prompt with no attachments can be located automatically. Missing support in a multi-line or file task is `unknown`. Scenario checks require `original` material. Mark transformed or reused material `derived` or `reused`. The reviewer checks semantic reuse, including renamed records, and decides which lines genuinely test the rule.

For a predeclared `verification: "fixed"` requirement, such as the columns of `events.csv`, a reviewer can set `delivery: "@file:events.csv"` in its origin. Use `@delivery` for the file list or a named scoring criterion for a custom check. The service can also find a single criterion explicitly assigned to the condition or a unique target linked through an earlier reviewed contrast. The same instruction can appear on every task. Credit comes from checking the actual delivery on a fresh, accepted input. A proposed check alone earns no credit. A whole-answer failure cannot locate a particular defect.

### Testing an error hypothesis

Before viewing answers or scores, the evaluator can include `risks` in the initial `plan_cases` or preparation-only `submit_assessment` request. Use `hypothesis` for one error or `hypotheses` for several errors that could occur independently under the same settings. A single error can affect several files.

Suppose `C1` requires an alphabetical list of names and a second file with the first name. The following fragment registers two errors.

```json
{
  "risks": [
    {
      "conditionId": "C1",
      "hypotheses": ["Keep input order", "Sort in descending order"],
      "purpose": "required",
      "scope": "joint",
      "targetFiles": ["names.csv", "first.csv"]
    }
  ]
}
```

The service assigns `H1` and `H2` in order and locks the settings. Evidence for one ID leaves the other open unless the reviewer also links the evidence to that ID and explains the result.

| Setting | How to choose |
| --- | --- |
| `purpose` | A gap on a `required` risk blocks approval. Use `exploratory` for an observation that can guide further testing. |
| `scope` | Use `joint` if detecting the faulty delivery is sufficient. Use `isolated` if the target must detect the error on its own. |
| `targetFiles` | Optionally restrict changes to the listed delivery paths. Use plain file names without the `@file:` prefix. |
| `criterion` | Optionally lock a specific check such as `@file:names.csv`. Leave it out when the service can determine the target from a file edit. |
| `planIds` | By default, one qualifying independent measurement can establish the distinction. Specify groups such as `["V1", "V2"]` when **each** group must establish it. Every named group must cover the condition. |

The private case reviewer submits a top-level `contrasts` list alongside `origins`. Each entry links the risk to the correct and faulty submissions. Repeat a risk ID for different checks. Several risks may share a submission if the reviewer explains how each error produces it.

Suppose `raw.csv` lists B followed by A. The reference `names.csv` lists A followed by B, and `first.csv` contains A. Both files have a `name` header. This review fragment describes how both errors yield the same incorrect files.

```json
{
  "origins": [
    {
      "requirement": 1,
      "method": "original",
      "records": [{"source": "inputs/raw.csv", "lines": [2, 3]}]
    }
  ],
  "contrasts": [
    {
      "riskId": "H1",
      "derivation": "The input starts with B. Keeping input order puts B before A and selects B first.",
      "changes": [
        {"path": "names.csv", "find": "A\nB", "replace": "B\nA"},
        {"path": "first.csv", "replace": "name\nB\n"}
      ]
    },
    {
      "riskId": "H2",
      "derivation": "Descending order also places B before A and selects B first.",
      "changes": [
        {"path": "names.csv", "find": "A\nB", "replace": "B\nA"},
        {"path": "first.csv", "replace": "name\nB\n"}
      ]
    }
  ]
}
```

The service generates one correct submission and one shared negative control. It [binds the file checks](SCORING.md#check-one-failure-at-a-time) before scoring the controls. The reviewer is responsible for showing that each simulated result follows from the input. A successful control establishes what the grader detected. To close a required risk, the selected version also needs an eligible, measured answer on that input. The answer's own pass or failure remains a separate finding.

Check `acceptance_state.risks` for each risk's status, recorded checks and `open` flag.

| Status | Meaning |
| --- | --- |
| `indistinguishable` | The target sees the same result from both behaviors. Use `changes: []` or the same positive and negative index. Choose another input if the risk remains open. |
| `joint` | The target rejected the negative control. Evidence comes from a whole-delivery check, several changed outputs or several triggered checks. This satisfies a joint scope only. |
| `verified` | The target accepted the positive control and rejected the isolated error. |
| `unverified` | A link, measurement or control result is missing or invalid. |
| `not_applicable` | The recorded finding excludes this check on this answer. It supplies no positive evidence. |

These checks establish how the grading method handles the supplied controls. The reviewer is responsible for deriving those controls from the stated error. A passing check alone cannot establish that a particular implementation would produce the proposed negative example. When that distinction matters, run both implementations on the actual input and compare their outputs before claiming the input can distinguish them.

A routine case can demonstrate the condition without distinguishing every risk. For instance, if the input already lists A before B, preserving input order looks correct. The earlier result on B followed by A still counts within its planned scope. The service keeps both observations. Withdrawing a measurement or using the input to guide version selection can remove its independent credit.

### Completing a pending control

An accepted task can have a pending check for a required risk. If the service has sealed an answer, `acceptance_state.sealed` lists the comparison, grading version and outstanding risk IDs. Call `inspect_sealed` with the comparison number to read the original task, reference and methods. The answer and grade stay hidden.

Call `complete_controls` with `comparison`, `version`, `riskId` and `derivation`. For a built-in file task with complete text references and no required reply, submit `changes` as above. Otherwise supply `criterion`, a list of simulated submissions in `tests`, and their one-based `positive` and `negative` positions. Each call addresses one pending risk. The service checks the new examples against the locked method and records the evidence separately. Once all pending checks succeed, it can open and grade the saved answer. Additional controls cannot supply missing input provenance, change the reference or expand the reviewed conditions.

For an answer that already has a grade, use [diagnostic controls](SCORING.md#check-an-existing-measurement). To isolate an existing error, restore the other outputs to their correct values while preserving the reviewed positive example and target error. Neither kind of control adds another actual input or repeat.

### Reading case measurements

An extra public probe can be [left unmeasured on the selected version](DIAGNOSIS.md#selecting-a-version). The record in `unmeasuredProbes` earns no credit. Any gap in the planned scope remains visible. A recorded failure remains a result even if the agent stops exploring.

Each planned behavior needs a valid, independent measurement on the selected version. A planned `paired` comparison needs a valid verdict on both versions. If the starting verdict is missing, the candidate's valid result still counts toward its own requirements. For conditions linked by `together: true`, the measurements must come from the same input. The service counts the distinct input once, even if a batch contains many rows or a rubric covers several conditions. Public trials, historical replays, script checks, repeated answers and reinstall checks add no fresh independent inputs.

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

A later version can replay surviving criteria when their definitions, scripts and controls can be isolated safely. A free-form reference containing a withdrawn assertion or a script shared with that assertion can prevent replay. An unresolved dispute leaves the affected comparison inconclusive. A failed review calculation can resume from the recorded code and error.

## Checking actual answers

Use `inspect_execution` to read the chosen version's saved answer. For public development cases, `{"comparison":1,"view":"operations"}` selects just the task environment operations. Use `{"comparison":1,"operation":2}` to select a recorded sequence number. The independent reviewer cannot use this view to expose sealed operations. Missing or ambiguous sequence numbers leave ordering unknown. Compare the recorded business effect with final measurements before deciding what succeeded.

For a diagnostic calculation, call `verify_python` with the comparison number, condition IDs, code and expected output. The service runs the code offline on copies and compares standard output exactly, including final whitespace. A missing newline can cause a mismatch in the diagnostic itself.

The service records the diagnostic and its link to the original measurement. It retains the answer's reviewed scope. A matching diagnostic cannot expand independent coverage or reverse a measured failure. A mismatch can reopen an approval and leave the condition unverified. The mismatch alone cannot determine failure or authorize revision. A later independent grading review can resolve a discrepancy only within the scope it examined.

## Deciding when to stop

When a submission leaves a gap with a possible remedy, the service saves valid opinions and returns `recovery` suggestions. For example, the evaluator might retrieve an existing observation, finish a pending grading dispute or measure a missing planned input. The evaluator decides whether a further check can change the conclusion. A repeated suggestion with `noProgress: true` signals that the same gap remains. Once the plan is complete and counterexamples have been cited, resubmitting the same unresolved findings without new measurements can close the review. Each missing, unverified or errored item needs an explanation. The service keeps that explanation as the reason for stopping.

An opinion includes the condition, status, evidence references and reason. Its optional `stopReason` applies to that condition. If the evaluator cannot finish the planned checks, it must explain the remaining gap in the top-level `submit_assessment.stopReason`. A reason for stopping cannot replace a reference to a known counterexample. If there are no eligible independent inputs from the outset, `plan_cases` can record a `stopReason` instead of inventing cases.

For example, if the user permits exactly two inputs and both were used for development, the reviewer can cite those results as context, report `unverified` for independent acceptance and explain that the allowed inputs are exhausted. Untested conditions remain `missing`. A stopping reason supplies no evidence and an incomplete plan cannot establish that all its requirements were met.

Check the extra repeats as well as the distinct inputs. A failed repeat counts against the version that produced it even if the first answer passed. Even a fully measured plan describes only the observed cases. It cannot establish a future success rate.

Open **Acceptance** in the [Console run view](PROCESS.md). During the review the panel counts submitted opinions, including failures and unresolved items. After completion, expand a condition to see its method, result, explanation and linked evidence. A link from an earlier round opens that round's case. For linked public documents, open a cited passage to inspect the text read at the time, visit the URL or download the saved copy.

## Proposing a version

The evaluator includes `proposal` with the final `submit_assessment` when several positive choices are available. With at most one such choice the service can finalize the saved verdict without a proposal. The service links the evidence cited for individual conditions. Optional `proofIds` name additional observations already seen for this version. For example, after recording opinions on starting version 0, the evaluator could submit the following if `V0P1` and `V0P2` support the result.

```json
{
  "proposal": {
    "selection": "keep",
    "reason": "The starting version routed both batches correctly and preserved order. No change is needed for the requested behavior.",
    "proofIds": ["V0P1", "V0P2"]
  }
}
```

The service checks the proposal against the [recorded results](#reading-a-decision). If a choice lacks support, the evaluator receives the eligible choices and can revise the proposal without resubmitting the saved findings. A proposal for `alternatives` requires evidence for both versions and a trade-off the user can decide. For example, both versions can qualify on quality while one uses fewer requests and the other finishes sooner. The evaluator can flag the choice for a stated preference when both measurements are complete. Observations alone cannot authorize an upgrade. A missing check can instead lead to `no_selection`. Request clarification with `question` only for a material ambiguity in the user's rules. Omit `proposal` when requesting clarification or revision.

In **Independent** mode, an improvement on a public task with no regression and a tie on independent tasks can support a change within the measured scope. The report then shows zero independent gains. An observed component read or invocation alone cannot establish that the component caused the improvement. If the user asked for a specific improvement, check that objective separately. Meeting the ordinary requirements alone cannot justify keeping the starting version when the user explicitly requires an improvement.

For paired measurements, each behavior condition's `comparison` links the cases that were `fixed`, `regressed`, `unchanged` or `unknown`. An aggregate file failure leaves its location unknown. The portable `assessment.requirements` reports only counts of distinct checked requirements. A requirement can improve on one input and regress on another, so those counts may overlap. A tie counts as unchanged only when all comparisons for that requirement agree. A fix to ordering and a new omission of a required station therefore remain visible even when both whole answers failed.

**Specified** can support a trial within the supplied checks alone. A failed extra diagnostic outside that scope is reported as a limitation. **Repair** requires a demonstrated fix on the first public case and a different previously passing case that still passes before recommending a trial. **Trial** and standalone [component comparisons](CONTRASTS.md) leave overall fulfillment unassessed.

See [private research tools](RESEARCH.md) and [interruption recovery](RECOVERY.md) for workspace scope, external calls and persistence.

## Replaying saved decisions offline

From the repository root, run the following against a stopped service's database or a [restored backup](BACKUP.md). Adjust `HG_CUSTOMIZATION_DIR` for a custom location.

```sh
data="${HG_CUSTOMIZATION_DIR:-$HOME/.local/share/harnessgrad/customization}"
node customization/tools/replay-acceptance.ts "$data/customization.sqlite"
```

The tool reads completed independent runs, excluding simulated work, child comparisons and component removals tested in isolation. It consults saved observations without calling models or rerunning grading programs. It leaves the original database and packages unchanged.

Compare `historical` with `fromSavedCoverage` and `fromEvidence`. The latter recomputes coverage from retained observations and excludes `summary-only` records, so totals can differ. `afterDelivery` includes recorded failures after reinstall. Inspect `reports` and `issues` for inconsistent records and Console output checks. When a run has no recorded proposal, replay can check the decision rules but cannot recover the choice a reviewer would have made.
