# Independent acceptance

During development, the main agent and acceptance agent collaborate autonomously on demand via `request_review`. When you want a dedicated single-pass independent opinion on the locked delivery target in a fresh context, commission delivery-version independent review explicitly with `deliveryReview: true` (or `--delivery-review`). Use **Specified** to check only the cases you supply, **Repair** to prove a targeted fix, and **Trial** to inspect outputs without a recommendation.

Suppose the goal is to route orders and preserve their input order. A single order can establish the correct route. To test ordering, the reviewer needs several orders in a distinctive sequence. Console can show separate findings for both conditions under the same user request. A routing error on the batch leaves a valid ordering result intact.

## Reading a decision

The main agent selects the version to **test**. The evaluator can propose which version to use. The service checks which choices the evidence supports. Choosing which version to use in a project remains a [separate user action](process.md#select-or-install-a-version).

| Question | Fields in the run report | How to interpret them |
| --- | --- | --- |
| Does each version meet the requirements? | `assessment.fulfillment` for the version tested, `assessment.baseline` for the starting version | `met` applies to the measured scope. A confirmed violation gives `unmet` even if other checks are missing. `unverified` means the evidence is insufficient. `notAssessed` applies to trials and standalone component comparisons. |
| Did anything improve? | `assessment.comparison`, `gains`, `losses`, `independentGains` and `efficiency` | Compare the same checks on matched inputs. Keep observed improvements, regressions and [efficiency targets](contrasts.md#comparing-answer-costs) separate. |
| Which version does the evaluator suggest? | `decision`, `opinions`, `choices`, `assessment.recommendation` and `conclusion` | Multiple conditional opinions can coexist for the same version/side (`choices.reuse[]`, `choices.replacement[]`, each with natural-language `condition`); stating facts or doubts never forces a recommendation direction (`action` optional). Signed `opinions` combine the lead agent's rationale, acceptance findings, and post-completion revisions (`supersedes` by the same author, `rebuts` by another role). Top-level `decision` maps active replacement opinions to `adopt`, `keep`, `alternatives`, or `no_selection` (where `assessment.recommendation` distinguishes `pending`, `stale`, and `abstained`). |
| What happens next? | `nextAction` during work, `assessment.next` with the result | Each action names its owner and reason. A run can finish with unresolved checks. Read `assessment.gaps` for known failures and missing evidence. |

For example, both versions might pass a public trial while only the candidate was tested on fresh orders. The candidate can meet all its requirements. The public tie alone cannot establish that the starting version would also work on fresh orders. If both versions pass the independent checks and there is no other demonstrated benefit, keeping the starting version can be justified.

The [delivery report](delivery.md) separately records installation, tool checks, replay and removal. A failed installation can delay a download while preserving unrelated observations; when `eligibleTrials === 0` and all required technical installation checks pass, `report.task` is marked `uncertain` without withdrawing valid independent evidence. New facts—failed required entry on reinstall or supplement, a formal regrade overturning cited results (including repeats), identical deployments on both sides, direct material revocation, or incomplete/failed mandatory `user_only` checks (strictly in the user view)—selectively mark dependent opinions `invalidated` or `pending_review` without blanking clean text or clearing unrelated opinions. A downloadable ZIP can accompany `keep` or `no_selection`.

## What the comparison measures

When the service designs the public trial, the designer proposes an evaluation protocol. It identifies passages in the goal or user reference and explains which information an ordinary request supplies. The service saves the original passages, assigns rule IDs and labels the scenario as inferred when the designer has no valid citation for it. Check that assumption before interpreting a gain.

For example, include the same rate table in both requests to test fee calculation from supplied rules. To test whether the installed component carries an internal rate policy, give each version the ordinary order alone. A successful answer in the second experiment shows that the version handled that particular order under those conditions.

For a paired check, both versions receive the same task prompt, inputs and requested output paths. The service keeps the grading criteria, expected outputs and grader controls out of the answering harness's task materials. A user can supply a prompt and ask the service to derive the expectation separately.

The author can [save a candidate before preparing a trial](diagnosis.md#choosing-what-to-run). A draft alone supplies no evidence. **Repair** requires a starting trial. In the other modes the author may skip the starting answer for the first public case. A valid result for the selected version can then stand on its own, with no gain or loss recorded for that case.

## Who does what

| Participant | Responsibilities | Information available |
| --- | --- | --- |
| Main Pi session | Develop plugins, author direct or planned trials (`add_probe`), run offline recomputations (`recompute_records`), request peer review (`request_review`), handle user messages verbatim (`reply_to_user` / `request_revision`), and lock a target (`finish`) | User goal, reference, user messages, authorized development materials, explicitly shared `user_only` originals (`read_shared_material`), public trials, and peer review replies |
| Acceptance Pi session | During development, answer `request_review` (with `read_review_material`, `record_review_finding`, `run_review_trial`, `recompute_records`, and authorized research). When `deliveryReview: true`, run a single-pass fresh-context review of the locked target (`run_probe`, `compare_probe`, `repeat_probe`, `attach_criterion`, `inspect_records`, `recompute_records`, `read_calculation`, `probe_locked_script`, `probe_criterion`, `inspect_component`, `inspect_citation`, `inspect_research`, `read_development_dialogue`, `read_shared_material`, `submit_assessment`) | Authorized goal, references, development materials, known counterexamples, unresolved disputes, lazy on-demand development dialogue index, and the locked target's verified executions and artifacts |
| Isolated grading and optional case helpers | Execute deterministic and model grading on anonymous answers; optionally generate inputs when delegated | Material strictly required for the assigned step |
| Answering harness | Perform the assigned task with the selected components | Prompt, supplied files and required output paths |
| Service | Lock versions, freeze `closingCutoffSequence`, enforce security/credential and material-purpose boundaries (`development` vs `user_only`), verify deliveries, and run isolated user-only verification | Run records, execution receipts, and installation state |

The Pi sessions can use the same customization model. Isolation limits information sharing. Separate sessions can still repeat the same mistake.

## When the evaluator runs

1. During development, the main agent and acceptance agent collaborate directly on demand via `request_review` (including optional `focus`, `files`, `examples`): multi-question review sessions process queued questions one at a time (`followUpMode: 'one-at-a-time'`) with peer tools bound strictly to the active submission's `requestId` (never guessing the queue tail and pausing affected operations on ambiguity), live permission/summary refresh, `digest`-checked pagination on `read_review_material`, and consultation usage metered under `usageByWork.review`. The acceptance agent reads authorized shared materials, records locatable file/trial findings (`record_review_finding`), runs offline recomputations (`recompute_records`), constructs counterexamples and runs real trials (`run_review_trial`), performs authorized web research/discovery (or `run_public_research`), questions conclusions, and retains disagreements without deducting delivery-version review.
2. Ordinary commissions deliver directly after development and clean-install checks, presenting the verified delivery records and reports without scheduling a separate delivery-version review.
3. When the user explicitly delegates delivery-version independent advice (`deliveryReview: true` or `--delivery-review`, including on fixed reused bundles with `reuseSkill: true`), the acceptance agent runs once in a fresh independent context bound to the locked target after the candidate is selected. Initial scope provides the goal, authorized materials, `knownCounterexamples`, `unresolvedDisputes`, and a lazy `developmentDialogueCount`/`developmentDialogueIndex` (`read_development_dialogue`, live-gated by authorization) without pre-stuffing development dialogue prose or persuasive narratives.
4. The evaluator can review existing evidence (`inspect_records`, `recompute_records`, `read_calculation`, `probe_locked_script`, `probe_criterion`, `inspect_component`, `inspect_citation`, `inspect_research`), run single or batch direct probes, comparisons, or repeats (`run_probe`, `compare_probe`, `repeat_probe`, `attach_criterion`), and check gaps. A failed tool call or a rejected grading program provides no evidence that the candidate failed.
5. The evaluator submits optional condition results (`record_assessment` / `results`), [scoped findings](field-study.md#report-and-feedback), limitations, and any grade disagreements (`disputes`) with `submit_assessment`. Findings report directly to the user; disagreements between the main agent, automatic grader, and acceptance agent are preserved explicitly.

### Material boundaries and evidence attribution

Material purposes are strictly limited to two classes:
- `development`: shared between the main agent and acceptance agent during development and review.
- `user_only` is the default for separately submitted checks. The service checks the selected version with a deterministic evaluator or an authorized grading model. Results go to the user and can limit a recommendation. Only the cases and optional results the user explicitly shares enter development.

Authorized business wording in collaboration replies, findings, and limitations is not censored for word-form prose; publication and display enforce real credential/host-secret hygiene (`withheld_access` only for protected secrets or restricted paths) and factual attribution. Direct material provenance is preserved across continuations without rebuilding synthetic material groups.

When a continuation builds on a previously reviewed run without requesting a new delivery-version review, the run records `priorDeliveryReview` so the reviewed older version and unreviewed new version remain explicitly distinguished.

Planned or ad-hoc trials can run with `observeOnly: true` to record answers and traces without preset reference answers; attaching a scoring criterion later via `attach_criterion` verifies answer reusability and records the result explicitly as post-hoc (`priorBlind: false`).

## Planning independent cases

A reviewer can inspect measurements and report an opinion without registering a plan. When checks require an agreed set of inputs, repeats or comparisons, use `plan_cases`. Include a top-level `basis` alongside `plan` to bind the conditions and objectives to the review.

If a team selects a version based on its performance on a set of orders, those orders remain useful for regression checks. To assess performance on different orders, use other inputs and describe the limits of the comparison.

When the user explicitly requires an improvement over the starting version, supply the behavior condition IDs in `basis.improvementIds` in the initial plan. Each listed condition needs a fresh independent pair where the original fails that condition and the candidate passes it. The reviewer links the measurement to its condition ID. Matching public trial labels cannot establish this gain. If the user requests better handling of both returns and exchanges, bind both conditions even if they cite one sentence. Correcting a return while continuing to handle exchanges correctly establishes improvement on returns alone.

An absolute goal such as “preserve order” belongs in `add_conditions`. “You may keep the starting version” gives permission. Neither statement requires a gain. The service derives the output lists `basis.objectives` and `basis.tradeoffs` from bound conditions and metrics. Free-form quotes in either input field are rejected before lock so the reviewer can correct the plan. The service rejects changes to this basis after planning. A stated preference does not relax a required check. Missing measurements, contradictory grades, failed repeats and observed regressions remain visible. The service applies no inferred numerical tolerance. For an explicit target or allowance on mean answer duration or mean model request count, register `basis.efficiency` with the initial plan. See [comparing answer costs](contrasts.md#comparing-answer-costs).

In **Independent** mode the evaluator uses `add_conditions` to register requirements, then plans fresh inputs for the behavior conditions. A run that only checks artifacts or recorded actions can use direct inspections. A run reusing a fixed installation can have an independent plan without a new [public trial plan](diagnosis.md#planning-public-trials).

Use `plan_cases` with `plan`. List the conditions each group must test in `conditionIds` and optional observations in `observeIds`. You can plan in stages. Explain the mix of ordinary inputs, targeted counterexamples and exploratory cases. There is no fixed number per category.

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

Separate what the user requires from how the evaluator plans to measure it.

- **User instructions.** If lines 2–3 of the goal explicitly require independent checks of the routing rule on two different inputs, add `"obligations": [{"lines":{"first":2,"last":3},"conditionIds":["C1"],"count":2}]` alongside `items` in the first plan. Omit `conditionIds` for an overall count. An obligation listing several conditions needs every listed check on each counted input. Specify `repeats` only for an explicit number of extra answers per input. The evaluator interprets the instruction. The service saves its source lines and revision, then checks actual evidence from the eligible groups. Stay within the input scope named by the user.
- **Separate quotas.** Suppose the user requires one Chinese podcast and a different Japanese podcast, both checking `C1`. Plan one group for each language. Include `"planIds":["V1"]` on the first obligation and `"planIds":["V2"]` on the second. The service rejects ambiguous or overlapping groups before lock. Each distinct input contributes to one such quota. The evaluator still needs to verify the language of each input. If a total explicitly includes both groups, register that total with `"shareInputs":true`. A single unrestricted count can omit `planIds`. Public plans use the same rules with `P1`, `P2` and so on.
- **Evidence for a conclusion.** If the user specifically requires preserving order while routing, register the order condition with `sameInputAs: ["C1"]` after registering routing. One independent answer must establish both behaviors. If the user requires stable behavior, choose `verification: "stability"` and obtain at least one additional measured answer on the same input.
- **Experiment design.** Optional trial plans, agent self-authored conditions, group sizes, `together` and planned repeats report progress without expanding user hard constraints. Changing or abandoning an optional group preserves user requirements, prior answers and any counterexamples.

Only inputs available to the reviewer can be assigned to a planned group. A `user_only` case stays outside the plan. Rerunning a known input provides regression evidence.

The evaluator can [check a reference program](scoring.md#reuse-private-programs-across-cases). The service binds that calculation to the requirements revision and supplied materials. A successful reference calculation gives no credit to the selected version.

Call `run_probe` to author and execute a single test or a batch (`cases: [...]`) directly on the locked version—providing `prompt`, optional `expected`/`exact`/`match`/`scoring`/`outputs`/`evaluators`/`inputs`/`deliverables`/`reply`/`service`, `provenance`, `conditions`, `doubts`, `baseline`/`paired`, `repeats`, `observeOnly`, and optional `planId`, `sample`, and `conditionIds` when working with a plan:

```json
{
  "planId": "V1",
  "sample": 1,
  "conditionIds": ["C1", "C2"],
  "purpose": "Use distinct, nonmonotonic order IDs with a mixture of single and competing flags.",
  "prompt": "Route orders: 009 pickup+review, 002 pickup, 005 review",
  "expected": "009 REVIEW\n002 PICKUP\n005 REVIEW",
  "exact": true,
  "paired": true
}
```

You can also omit `prompt` (or direct criteria) when you want an isolated helper to draft a case for a `purpose`. For a second planned input, use `sample: 2` with a different input. A same-input repeat cannot fill a new distinct-input position. In `acceptance_state`, check `pendingSamples` for the next input in each unfinished group and `unplannedConditions` for behavior conditions still missing from the plan.

Use `compare_probe` to add a missing starting-version baseline execution to an existing probe, `repeat_probe` (with `comparison`, `total`, `reason`, and optional `paired: true`) to check stability across repetitions, and `attach_criterion` to attach a post-hoc criterion to an earlier `observeOnly` observation (`priorBlind: false`).

When registering a behavior, choose `verification` according to what the user needs.

| Mode | Evidence needed |
| --- | --- |
| `scenario` (default) | Fresh material supporting this behavior, checked on the required versions. |
| `fixed` | A checked property of the actual delivery on a fresh input. Link the output to a verified criterion or file check. A repeated instruction alone supplies no evidence. |
| `stability` | Plan extra answers with `repeats`. Review the initial answer and each separate attempt on that input. |

A verified failed repeat blocks approval of that version even when a later input passed. An itemized failure appears in `failedFor`. Conflicting grades for identical evidence require review. Withdrawing a criterion excludes its results without erasing unaffected checks.

To add a group, call `plan_cases` with one `addition` containing the group fields and a `reason`. Use `method: "selected"` to check one version or `paired` to compare both versions on the same new inputs.

To retire unused positions, send an `adjustment` with `planId`, `reason`, `impact` and optionally a replacement `item`. The service retains prior work and protects commitments, including required joint and stability checks and the initial efficiency comparison. Use `pendingSamples` to see planned work. Each entry in `obligations.results` traces an instruction or claim to its measured `witnesses`, remaining inputs and missing repeats. One answer can satisfy several requirements, so `committedRemaining` and `committedRepeatsRemaining` give lower bounds on outstanding work. An unfinished experiment leaves a limitation. Each user requirement still needs evidence.

### Resuming or revising a run

[Resuming the same run](recovery.md#resuming-independent-acceptance) restores the selected version and saved checks. If a complete answer arrived after a pause, the service can verify it against the original task, side, execution environment, installed components and answer digest before using it. Files recovered from an incomplete response remain unconfirmed and receive no grade. An unresolved request may need a new call.

When user instructions change, a new revision can reuse a unique matching public answer from its direct parent in the same project. Every case carries a stable `caseId` independent of array order. An approved reuse records `reusedExecutions` with the original execution reference (`sourceRunId`, `executionId`, `reusedAt`) and verified match conditions (`conditions`: visible task/input, environment, ordered components, harness, version, model) without counting a new execution, and reused verdicts record `reusedFrom` provenance. Modifying a candidate never copies another candidate's answers or scores. The service applies the new grading rules. A requirement to measure an execution trace, an explicit component comparison or a reinstall requires fresh execution. Private answers stay out of public trials.

## Evidence and decisions

Each acceptance condition quotes a user requirement and describes the result and the proposed check. By default, `add_conditions` takes the quote from the goal. If the goal says “Apply the attached routing policy”, the reviewer can register each applicable rule separately with `source: "reference"`. Put the exact rule in `requirement` and quote the instruction from the goal in `authorityQuote`. The service verifies both passages against the original user material. The reviewer independently decides which rules the instruction covers. An ambiguous instruction may need clarification.

Ordinary references and research can help explain a rule or calculate an answer. Citing a passage during trial design gives it no authority over acceptance.

Within a project, `requirementId` links the same exact passage from the same source across versions. Editing the quoted text creates a new ID. A change in the surrounding goal, or in the reference or authorization for a reference rule, changes `requirementVersion` even if the quoted passage stays the same. Local labels such as `R1` and `C1` apply only to their own protocol and workspace.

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

Before measuring, inspect `capabilities` and each condition's `preflight` in `acceptance_state`. They describe observable facts, available tools and limits. A preflight provides no acceptance credit.

| Condition | Supporting evidence | What to check |
| --- | --- | --- |
| Behavior | Direct or planned comparisons from `run_probe`, `compare_probe`, `repeat_probe`, or authorized development cases | Check the applicable findings and which inputs qualify as independent for this condition. |
| Component or script | `inspect_component` reads the selected inventory, files or a comparison with an original. `probe_locked_script` exercises a bundled Python script offline. | Reading an original alone leaves the delivered component unchecked. A successful offline script run says nothing about its use during an answer. |
| Retained source | `inspect_citation` reads original material and recorded citations. The inventory contains the selected citation list. `check_evidence` verifies private research material. | Inspect the delivered citation when the user requires attribution. A privately located source alone establishes only what that source says. |
| Research during customization | `inspect_research` retrieves actual author activity. Pass `catalog: true` for successful plugin reads. | A download proves retrieval and a read proves access. Whether the author followed the material requires separate evidence. |
| Answer execution & recomputation | `inspect_records` retrieves inputs, answers, observed actions, checks, and references (with optional `conditionIds`). `recompute_records` and `read_calculation` run and revisit offline Python recomputations. | A generic command name can leave the exact invocation uncertain. Only actual execution output establishes program recomputation. |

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

Treat reuse of a published component as an artifact condition. Add a research condition when the goal also requires inspecting particular sources or alternatives. The catalog log includes versions the author opened and later discarded. To establish a read by the author, use the read receipt from this run. A search result or a read by the evaluator is insufficient.

## Coverage, independence and new scenarios

Before the versions answer, the reviewer lists each tested requirement once in `origins`, using its one-based number in `requirement`. The service derives three lists. Reviewers can report several concerns together in `issues` or send `issues: []` to accept the case.

| Question | Review record | Evidence shown to the evaluator |
| --- | --- | --- |
| Which conditions does this task exercise? | `covers` | The measurement links the reviewed `conditionIds`. |
| Which conditions have independent material? | `independentCoverage` within `covers` | `independentFor` also accounts for prior inputs and the case's origin. It describes provenance, regardless of success. |
| Which conditions involve a new branch, boundary or combination? | `novelCoverage` within `covers` | `novelFor` guides further testing. A familiar rule can still receive independent evidence from a new input. |

A mixed batch might repeat the returns used in development and introduce new orders without returns. The repeated records can reveal a regression. The new orders provide no independent evidence about returns. A later case with a different return can verify that rule independently.

In `records`, cite one-based lines or a unique quotation from the input, such as `prompt` or `inputs/raw.csv`. The service checks the citations and looks for the same records in earlier tasks, allowing for different order and preserving multiplicity. A one-line prompt without attachments can be located automatically. The reviewer also checks for semantic reuse, including renamed records.

Use `method: "original"` for new material. Set `independent: false` if the material cannot independently test this condition. Use `novel: true` for a new branch, boundary or combination. A meaningful change in order or grouping can test a sequencing rule. Cite the records, use `method: "derived"` and explain the effect in `transformation`. The evidence remains derived. Cosmetic changes, `reused` records and `unknown` sources earn no independent scenario credit.

For a predeclared `verification: "fixed"` requirement that the entire file match the reviewed reference, set `delivery: "@file:events.csv"` in its origin. Use `@delivery` for the delivery inventory. Give a narrower rule such as column order its own named criterion. A linked check can locate an error even when another file also fails. A rejection shared by several conditions cannot determine which failed. The service can also resolve a unique assigned criterion or a unique target from an earlier reviewed contrast.

Repeated instructions are fine. Credit comes from checking the actual delivery on a fresh, accepted input. Setting `independent: false` withholds independent credit for this condition even if the delivery passes. It preserves the observed result.

A [binary attachment](file-tasks.md#generating-related-file-checks) gives the reviewer metadata only. Its digest identifies the bytes and cannot establish what the file means. The service evaluates readable evidence for other conditions separately. A fixed byte comparison needs the corresponding observation on the actual submission.

### Testing an error hypothesis

The evaluator can include `risks` in the initial `plan_cases` request. Use `hypothesis` for one error or `hypotheses` for several errors that could occur independently under the same settings. A single error can affect several files.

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
| `purpose` | Use `required` to track a priority check and `exploratory` to guide further testing. An unfinished reviewer-designed experiment alone cannot veto acceptance. |
| `beforeReveal` | For a required risk, flag a requested control as missing when the available checks do not distinguish the risk. |
| `scope` | Use `joint` if detecting the faulty delivery is sufficient. Use `isolated` if the target must detect the error on its own. |
| `targetFiles` | List eligible delivery paths without the `@file:` prefix. A control can affect a subset of those paths. |
| `change` | Optionally distinguish a [missing file, zero-byte file or changed content](file-tasks.md#testing-file-errors) with `missing`, `empty` or `content`. A scoped `@delivery` check tests omission. |
| `criterion` | Optionally lock a specific check such as `@file:names.csv`. Leave it out when the service can determine the target from a file edit. |
| `planIds` | By default, one qualifying independent measurement can establish the distinction. Specify groups such as `["V1", "V2"]` when **each** group must establish it. Every named group must cover the condition. |

The reviewer submits `contrasts` alongside `origins`. Use `riskId` to refer to the registered hypothesis. For a new exploratory error, give the one-based `requirement` and a `hypothesis`. Several risks may share a submission if the reviewer explains how each error produces it.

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
      "supportsHypothesis": true,
      "derivation": "The input starts with B. Keeping input order puts B before A and selects B first.",
      "changes": [
        {"path": "names.csv", "find": "A\nB", "replace": "B\nA"},
        {"path": "first.csv", "replace": "name\nB\n"}
      ]
    },
    {
      "riskId": "H2",
      "supportsHypothesis": true,
      "derivation": "Descending order also places B before A and selects B first.",
      "changes": [
        {"path": "names.csv", "find": "A\nB", "replace": "B\nA"},
        {"path": "first.csv", "replace": "name\nB\n"}
      ]
    }
  ]
}
```

The service generates one correct submission and one shared negative control. It [binds the file checks](scoring.md#check-one-failure-at-a-time) before scoring them. To complete the planned experiment, the selected version also needs an eligible, measured answer on that input. Its own pass or failure remains a separate finding.

In `acceptance_state.risks`, `status` summarizes the grader tests prepared before the answer was visible. `open` flags a priority check that still lacks evidence for its requested scope.

| Status | Meaning |
| --- | --- |
| `indistinguishable` | The target sees the same result from both behaviors. Use `changes: []` or the same positive and negative index. Choose another input if the risk remains open. |
| `joint` | The target rejected the negative control. Evidence comes from a whole-delivery check, several changed outputs or several triggered checks. This satisfies a joint scope only. |
| `verified` | The target accepted the positive control and rejected the isolated change. |
| `unverified` | A link, measurement or control result is missing or invalid. |
| `not_applicable` | The recorded finding excludes this check on this answer. It supplies no positive evidence. |

Read `hypothesisStatus` separately. Rejecting a file with a wrong header can verify a grader check while leaving a sorting hypothesis `unassessed`. Use `derivation` to explain the connection and `supportsHypothesis` to record the reviewer's judgment. Omit the flag when uncertain. The service reports `supported` only with explicit support on qualifying checks across the requested scope. A reviewer can also identify an `unsupported` hypothesis. Inspect individual `checks` for the actual changes and judgments.

A routine case can demonstrate the condition without distinguishing every risk. For instance, if the input already lists A before B, preserving input order looks correct. The earlier result on B followed by A still counts within its planned scope. The service keeps both observations. Withdrawing a measurement or using the input to guide version selection can remove its independent credit.

### Checking a recorded measurement

After grading, call [`check_evaluation_controls`](scoring.md#check-an-existing-measurement) with `comparison`, `version` and `tests` or eligible file `changes`. To link a registered risk, include `riskId` and `derivation`. For handwritten examples also give `criterion`, `positive` and `negative`. No earlier negative control is necessary. The result is `diagnosticOnly`. Linked checks appear with `source: "diagnostic"` and leave the original grade, risk status and hypothesis assessment intact. A diagnostic check does not add an input or repeat.

### Reading case measurements

An extra public probe can be [left unmeasured on the selected version](diagnosis.md#selecting-a-version). The record in `unmeasuredProbes` earns no credit. Any gap in the planned scope remains visible. A recorded failure remains a result even if the agent stops exploring.

Each required behavior needs a valid, independent measurement on the selected version. A planned `paired` comparison needs a valid verdict on both versions. If the starting verdict is missing, the candidate's valid result still counts toward its own requirements. To complete a group position marked `together: true`, the measurements must come from the same input. The service counts the distinct input once, even if a batch contains many rows or a rubric covers several conditions. Public trials, historical replays, script checks, repeated answers and reinstall checks add no fresh independent inputs.

The evaluator lists the intended behavior conditions in `run_probe` (via `conditionIds`), including fixed constraints. The response and `acceptance_state` show proof IDs and the following fields.

| Field | Meaning |
| --- | --- |
| `passedFor` | Conditions with a passing independent measurement on this case. Other cases may still contain counterexamples. |
| `failedFor` | Conditions with a measured failure that the service can attribute to them. |
| `unresolvedFor` | Items needing review, including an unlocated whole-task failure or a diagnostic discrepancy. |
| `unknownOriginFor` | Items lacking a verifiable input reference in this review. |
| `contrasts` | The condition and observed status of each declared error check. |
| `replacementFor` | Conditions still missing independent support after a criterion was withdrawn. |
| `remainingConditions` | Requested checks still open across this version's evidence, taking explicit stopping decisions into account. |

The service counts each case once in the comparison total. It evaluates each requirement separately for acceptance. A case can have several passing findings and one failure. A withdrawn test or an inapplicable finding earns no credit. An identical grading input that receives conflicting judgments under the same rules requires review.

## Grading and recording disagreements

### Before the answers are collected

Use built-in comparisons (`exact`, `rubric`, file `evaluators`) for straightforward cases, or pass an optional `scoring` plan directly to `run_probe` (or `add_probe`). Each criterion has a unique ID and can reference a registered behavior condition such as `C2`. Multiple criteria may address the same condition. Choose a deterministic comparison for a specified value or file and a model judgment for open-ended work. A Python grader must pass its control cases before it can determine an outcome. See [scoring methods and controls](scoring.md) and [file comparison rules](file-tasks.md).

Exact differences identify the first differing Unicode character or the end of the answer, including whitespace and trailing newlines.

### After the answers are collected

Model grading uses anonymous answers. The grader cites answer lines for a judgment or reference lines for a suspected defect in a criterion. The service verifies that the cited lines exist. Their relevance still requires judgment.

When the acceptance agent disagrees with an automated verdict or wants to diagnose a frozen grader, it can:
- Inspect the raw submission, actions, and grading breakdown with `inspect_records`.
- Recompute independently in offline Python with `recompute_records` (and revisit saved calculations with `read_calculation`).
- Diagnose a frozen Python grader with `probe_criterion` or test controls with `check_evaluation_controls`.
- Record any unresolved grade disagreement explicitly in `submit_assessment.disputes` (`{ cite, criterion, reason, recordOnly? }`), which preserves both the original verdict and the disagreement alongside explicit limitations directly in the assessment.
- On a completed run, users can also apply a revised scoring plan via `regrade` (separate manual report that also saves regraded `repetitions`) or `regrade-scoped` (durable `operationId`, preserving completed row results on partial failure, suspending only affected comparisons, checking both top-level and repeat flips, and metering grading calls under `usageByWork.grading`).

## Checking actual answers

Use `inspect_records` (passing `cites` and optional `sections` such as `["input", "answer", "actions", "check", "reference"]`, or `comparison` with optional `conditionIds`) to inspect the chosen version's saved answer, files, observed tools/service/environment actions, and check findings. Evidence delivery accounting tracks verifiable complete records across sequential reads, jump-reads, and merged byte ranges while keeping partial, truncated, or index-only reads scoped strictly to what was actually delivered. Missing or ambiguous sequence numbers leave ordering unknown. Compare the recorded business effect with final measurements before deciding what succeeded.

For an independent offline calculation, call `recompute_records` with `cites` and Python `code`. The service runs the code offline in a fresh networkless standard-library sandbox over verified copies of the selected answers and records the calculation (which can be revisited with `read_calculation`). A matching calculation cannot expand independent coverage or silently overwrite a recorded verdict; it provides verifiable evidence for the reviewer's findings and limitations.

## Deciding when to stop

An opinion submitted via `record_assessment` or `submit_assessment.results` includes the condition `id`, `status`, optional `proofIds`, and `reason` (plus optional `stopReason`). When a user quota or planned pair for a registered improvement or cost comparison is incomplete, use `submit_assessment.stopReason` and `limitations` to identify the gap, the reason for stopping, and its impact directly—`submit_assessment` records honest gaps and limitations instead of bouncing through a forced recovery loop. Optional exploration can finish without `stopReason`. A stop reason leaves missing evidence unresolved and cannot replace a reference to a known counterexample. If there are no eligible independent inputs from the outset, `plan_cases` can record a `stopReason` instead of inventing cases.

For example, if the user permits exactly two inputs and both were used for development, the reviewer can cite those results as context, report `unverified` for independent acceptance and explain that the allowed inputs are exhausted. Untested conditions remain `missing`. A stopping reason cannot supply evidence or waive a commitment.

Check the extra repeats as well as the distinct inputs. A failed repeat counts against the version that produced it even if the first answer passed. Even a fully measured plan describes only the observed cases. It cannot establish a future success rate.

Open **Acceptance** in the [Console run view](process.md). During the review the panel counts submitted opinions, including failures and unresolved items. After completion, expand a condition to see its method, result, explanation and linked evidence. A link from an earlier round opens that round's case. For linked public documents, open a cited passage to inspect the text read at the time, visit the URL or download the saved copy.

## Recommending a version

Use `submit_assessment.findings` to distinguish the current batch, future use and replacement, or to record factual observations and doubts without forcing a direction (`action` optional or `defer`). A `batch` finding assesses a delivery. A `reuse` finding can advise `trial`, `use` or `avoid` for a specific version under a natural-language `condition`—multiple conditional opinions can coexist for the same version and side (`choices.reuse[]`). For a `replacement` finding, cite both comparable first answers for each input in scope (`choices.replacement[]`); use `replace`, `retain` or `split` with `condition` to express conditional trade-offs. Every answer/evaluation citation records stable `caseId`, `executionId`, `criteriaVersion`, and `evaluationVersion`; opinions concerning unexecuted cases, plans, materials, components, sources, deliveries, or recomputations use `originalRefs` without fabricating execution IDs. See [evidence requirements and counterexamples](field-study.md#report-and-feedback).

The service maps active `choices.replacement[]` opinions to `adopt`, `keep`, `alternatives`, or `no_selection`. Without an active replacement recommendation, `no_selection` can coexist with useful advice about a batch or conditional reuse. After completion, signed opinion revisions (`POST /api/customization/runs/:id/opinions` / CLI `add-opinion`) let the original author supersede their own currently valid opinion (`supersedes`, without altering other opinions) and let other roles (`planner`, `reviewer`, `user`, `service`) record signed rebuttals (`rebuts`) without rewriting the original author's record. New facts (failed required install/entry checks, formal regrades overturning cited results including repeats, identical deployments on both sides, direct material revocation, or incomplete/failed mandatory `user_only` checks in the user view) selectively mark dependent opinions `invalidated` or `pending_review` without blanking clean text or clearing unrelated opinions. A candidate can meet an absolute requirement without a matched baseline. That alone cannot establish a gain. A component invocation alone cannot establish what caused an improvement.

Aggregations (`experimentSummary`, `verifiedCoverage`, and `evidenceReport`) are computed directly from actual sealed execution and verdict records with explicit denominators and breakdowns: first attempts vs `repeats`, `observeOnly` observations separated, `reused` executions separated (`reused`, `reusedPassed`, `reusedFailed`), `distinctInputs`, `comparablePairs`, `criterionChanges`, and `executionFacts` (distinguishing command exits, recovered files, and business verdicts). `requirementEvidence` strictly records explicit requirement↔evidence linkages and never erases measured execution facts when omitted.

The service privately records which inputs contributed to feedback available to the selector, its recipient and purpose. Availability and confirmed receipt are separate. Once the decision is recorded, `assessment.afterFeedback` reports the remaining independent inputs, matched pairs and reviewed pairs where applicable. The original measurement stays attached to the version tested. Repeating an input that informed selection can check for a regression but cannot independently validate the resulting choice.

Use `assessment.paired` for the number of comparable cases. `publicPairs` counts public trials and `independentPairs` counts fresh pairs with independent coverage on both versions. A historical regression can belong to neither subset. `unpaired` counts planned single-version checks. `unverifiedPairs` counts attempted comparisons without comparable evidence. A single-version check adds no requirement changes. For missing evidence, `assessment.gapDetails` separates the selected version, the starting version and the comparison itself.

For paired measurements, each behavior condition's `comparison` links the cases that were `fixed`, `regressed`, `unchanged` or `unknown`. The portable `assessment.requirements` counts distinct reviewed requirements. A requirement can improve on one input and regress on another, so those counts may overlap. A tie without an observed change counts as unchanged. An unknown result contributes to the unknown count only if no pair resolved that requirement.

`assessment.checks` counts individual grading observations on matched cases. For example, two incorrect JSON files may be corrected while the required filenames and service calls were already correct. That gives two fixed checks, two unchanged checks and one improved case. File paths alone do not identify which business requirements improved. An overall file verdict alone cannot locate a failure. A joint scoring control tests whether the grader can detect a combination of errors. A control that cannot distinguish its two samples leaves a gap in the grader evidence. Neither control records a failure of the answering harness.

**Specified** can support a trial within the supplied checks alone. A failed extra diagnostic outside that scope is reported as a limitation. **Repair** needs a matched failure and pass on the [designated fault](diagnosis.md#selecting-a-version). Other cases that both versions passed count separately in `assessment.repair.preservedCases`. **Trial** and standalone [component comparisons](contrasts.md) leave overall fulfillment unassessed.

See [private research tools](research.md) and [interruption recovery](recovery.md) for workspace scope, external calls and persistence.

## Replaying saved decisions offline

From the repository root, run the following against a stopped service's database or a [restored backup](backup.md). Adjust `HG_CUSTOMIZATION_DIR` for a custom location.

```sh
data="${HG_CUSTOMIZATION_DIR:-$HOME/.local/share/harnessgrad/customization-v2}"
node customization/tools/replay-acceptance.ts "$data/customization.sqlite"
```

The tool reads completed independent runs, excluding simulated work, child comparisons and component removals tested in isolation. It consults saved observations without calling models or rerunning grading programs. It leaves the original database and packages unchanged.

Compare `historical` with `fromSavedCoverage` and `fromEvidence`. The latter recomputes coverage from retained observations and excludes `summary-only` records, so totals can differ. `afterDelivery` includes recorded failures after reinstall. Inspect `reports` and `issues` for inconsistent records and Console output checks. Without recorded findings, replay cannot determine what a reviewer would have recommended.

## Case validity and limits on conclusions

An answer can be correct on one input while a broader question remains open. For example, a case with one order can check its route without testing whether multiple orders stay in sequence. The reviewer records the limitation in `scopeLimits` and still checks the answer and scoring rules. The main agent decides whether to seek a more informative input. A completed observation counts as an execution. Its existence alone gives no credit for an unmeasured requirement.

The optional reasons distinguish a condition that did not arise, behavior that this case cannot distinguish, a missing measurement and a step already prompted. Goal line numbers are optional. If a reviewer marks a whole requirement as untested, claiming the same requirement in the coverage list triggers a correction. A wrong reference, an ambiguous task or a checker that accepts an invalid answer still needs a concrete issue. A limitation never clears one of those issues.

Public trial feedback and Console show the categories and verified goal positions. During independent review, the reviewer can read limitations in the check section of the record.
