# Independent acceptance

The main agent can consult the acceptance agent during development with `request_review`. For a separate opinion on the locked version, request `deliveryReview: true` or `--delivery-review`. The reviewer can inspect existing evidence, develop a counterexample or run further trials. A fixed reused bundle can go straight to this review.

The commission records which cases are mandatory, which versions to run, whether to observe or grade each answer, any repeats and the request for a recommendation. Independent review preserves these commitments. An opinion can question a result, identify missing evidence or advise different uses under different conditions.

Suppose the goal is to route orders and preserve their input order. A single order can establish the correct route. To test ordering, the reviewer needs several orders in a distinctive sequence. Console can show separate findings for both conditions under the same user request. A routing error on the batch leaves a valid ordering result intact.

## Reading a decision

A commission can end with the available work and no locked target. When a version is locked, check which package or starting version was tested. Choosing a version for a project remains a [separate user action](process.md#select-or-install-a-version).

| Question | Fields in the run report | How to interpret them |
| --- | --- | --- |
| Did each version meet the specified and registered checks? | `assessment.fulfillment` for the tested version, `assessment.baseline` for the starting version | `met` applies only to those checks. A confirmed violation gives `unmet` even if other checks are missing. `unverified` means evidence is insufficient. `notAssessed` includes cases with no agreed checks. The lead can still suggest a limited use based on comparable experiments. |
| Which checks count? | `evidenceReport.items[].scope`, `evidenceReport.gaps` | `specified` marks a mandatory user check, `registered` a check tied to a recorded condition, and `exploration` another trial. The input source alone does not determine scope. |
| Which attempt was scored? | `assessment.observations`, `diagnosticObservations` | First scored answers and repeats are separate. For a diagnostic observation, compare `firstAttempt` and `firstScored` for that version and input. A later `postHoc` judgment can expose counterevidence without adding a formal score. |
| Did anything improve? | `assessment.comparison`, `gains`, `losses`, `efficiency` | Compare the same checks on matched inputs. Check costs and regressions alongside gains. |
| Which version does each agent suggest? | `opinions[]`, `recommendationRequest` | Find each author’s text, target, conditions and references. The reviewer can give several conditional opinions or leave the choice open. |
| What happens next? | `assessment.gaps`, `operationPermissions`, `nextAction` when present | A run can finish with unresolved checks. Check which operations are currently available and what still needs attention. |

For example, both versions might pass a public trial while only the candidate was tested on fresh orders. The candidate can meet all the agreed checks. The public tie alone cannot establish that the starting version would also work on fresh orders. If both versions pass the independent checks and there is no other demonstrated benefit, keeping the starting version can be justified.

The [delivery report](delivery.md) covers installation, tool checks, replay and removal. A `not-applicable` task means no business check was run. See each entry’s `invocation` for an actual call after installation and `tool` for a separate check of its output. Read `operationPermissions` for the actions currently available. Check the validity of the [opinions](#recommending-a-version) that rely on each result. A downloadable ZIP can accompany `keep` or `no_selection`.

## What the comparison measures

Consult the original instructions alongside the agent's `interpretation`. The main agent can document requirements, sample counts and performance targets with `record_requirements`. Each correction retains the earlier interpretation. Check whether ordinary users supply the knowledge required for the task and which assumptions come from the agent.

For example, include the same rate table in both requests to test fee calculation from supplied rules. To test whether the installed component carries an internal rate policy, give each version the ordinary order alone. A successful answer in the second experiment shows that the version handled that particular order under those conditions.

For a paired check, both versions receive the same task prompt, inputs and requested output paths. The service keeps the grading criteria, expected outputs and grader controls out of the answering harness's task materials. A user can supply a prompt and ask the service to derive the expectation separately.

The author can [save a candidate before preparing a trial](diagnosis.md#choosing-what-to-run). A draft alone supplies no evidence. `trialSide` and each case’s `side` specify `selected`, `original`, `candidate` or `both`. A valid result for one version can stand on its own. Demonstrating a repair needs a matched comparison on the case named by `repairTargetCaseId`.

For an observation, each requested answer counts toward the input or repeat requirement without receiving a grade. An ungraded observation supplies no evidence of a pass, a failure or an improvement. Additional exploration cannot replace a specified task.

When the author keeps the starting version, `evidenceReport.commissioned` still identifies the candidate tested on each requested comparison, including optional cases. Required cases share one candidate. An optional result can describe a different candidate without counting toward those requirements.

## Who does what

| Participant | Responsibilities | Information available |
| --- | --- | --- |
| Main Pi session | Develop plugins, run trials (`add_probe`), recompute records (`recompute_records`), request consultation (`request_review`) and decide whether to lock a target | Authorized project material and development evidence |
| Acceptance Pi session | Consult during development or review a locked version in a separate context | Authorized material, original submissions and checks within the current role |
| Graders and optional case helpers | Evaluate anonymous answers or prepare and inspect a draft | Material needed to carry out the assigned task |
| Answering harness | Perform the assigned task with the selected components | Prompt, supplied files and required output paths |
| Service | Lock versions, freeze `closingCutoffSequence`, enforce material permissions and verify deliveries | Run records, execution receipts and installation state |

The Pi sessions can use the same customization model. Isolation limits information sharing. Separate sessions can still repeat the same mistake.

## When the evaluator runs

1. The main agent can send a question with `request_review` and optional `focus`, `files` and `examples`. Each consultation uses the active request and authorized development context. The reviewer can revisit source material, identify a defect, run a counterexample or recompute a result. Follow-up questions can reuse the authorized discussion. The service retains the questions, replies, references and trial records.
2. Ordinary commissions can proceed from development to delivery checks. A consultation never consumes a commissioned review of the locked version.
3. When the user requests a delivery review, the reviewer starts in a fresh context with the original task, locked target, authorized material, known counterexamples and unresolved disputes. The reviewer can [look up the lead’s decision, earlier interpretations and development discussions](field-study.md) on demand and choose whether to experiment further.
4. The reviewer can submit text directly, give conditional findings with citations and limitations, or record disagreements about particular answers. Assessments of registered conditions stay separate. `submit_assessment` closes this review. It cannot order a repair, switch the project version or grant access.

### Material boundaries and evidence attribution

Submit additional cases as `materialGroups` with `"purpose": "development"`. The main agent and acceptance agent can use these cases during development and review. The material receipt lists the permitted recipients for each group. Search and distribution each require their own authorization.

The service checks permissions for each use and recipient, including answering and grading models, on initial execution and recovery. A normal continuation carries forward active mandatory checks. Explicitly include optional groups to use them again. Answering a question or resuming the same work preserves the agreed scope. Observations record answers without grading them or adding passes to the evidence.

Separate fresh input, prior feedback and grading time. A reviewer may check a saved submission against a documented original requirement after the answer arrives. A standard introduced after inspecting the answer supports only a retrospective observation. Neither is a predeclared blind assessment, and neither adds an execution.

When a continuation builds on a previously reviewed run without requesting a new delivery-version review, the run records `priorDeliveryReview` so the reviewed older version and unreviewed new version remain explicitly distinguished.

Use `trialMode: "observe"` or a case’s `mode: "observe"` for a commissioned observation. For direct probes, use `observeOnly: true`. `attach_criterion` checks whether the saved submission is usable and labels a later judgment as post-hoc (`priorBlind: false`). The original answer remains an observation.

## Planning independent cases

Start with `acceptance_state`. Read the original user instructions, `commissionProgress`, known failures and unresolved disagreements. When the user specified cases, check those cases first. The reviewer can use authorized development records, inspect a component directly or run new trials. A requested fresh test requires a new execution.

| Question | How to check |
| --- | --- |
| What was submitted? | Use `inspect_records` with the answer's `cite` for the input, answer, recorded actions and grade. |
| What happens on another input? | Use `run_probe` with one task or a `cases` array. Choose `observeOnly: true` for an [ungraded observation](field-study.md#observe-a-new-synthetic-input-without-an-answer-key), or supply the relevant checks. |
| Was the starting version tested? | Check the actual side on the receipt. Use `compare_probe` to add a missing starting answer. |
| Is the result repeatable? | Use `repeat_probe` with the comparison number, cumulative number of extra answers in `total` and a `reason`. Set `paired: true` for both versions. |
| Does a different criterion change the judgment? | Use `attach_criterion` with `reason` and an execution ID, or with a comparison number to check the first answers and repeats on that row. Inspect `check.assessments` for later evaluations. |

A single batch of orders might exercise both routing and ordering. Check each conclusion against the actual data. If every order has the same priority, the batch cannot distinguish two priority rules. Where two inputs were explicitly required, this batch still counts as one input.

[Check a reference program](scoring.md#reuse-private-programs-across-cases) or [run a component script](field-study.md#compare-locked-scripts-on-the-same-files) when that can answer a narrower question. Neither diagnostic supplies a new end-to-end answer.

### Resuming or revising a run

[Resuming the same run](recovery.md#resuming-independent-acceptance) preserves the locked target and eligible evidence. Regrading an existing submission retains the source run and execution ID. A new answer has its own receipt. Check both the input history and answer history when deciding how much fresh evidence is available.

## Evidence and decisions

The reviewer may use `record_assessment.conditions` for focused checks. Reference `interpretation.requirements` with `requirementId`, or cite the user's instruction with `requirement` or `passages`. Explain the interpretation in `description`. These notes are optional and do not add new obligations to the commission.

Ordinary references and research can help explain a rule or calculate an answer. Citing a passage during trial design gives it no authority over acceptance.

In Console, open **Sources and scope** on a case to review its stated conditions, doubts and saved sources. When a case links sources to individual criteria, `trialMaterials.criterionEvidence` records the criterion ID and the evidence IDs used at that time. Follow corrections even when the wording or source changes. An opposing judgment remains available alongside the evidence it cites.

During delivery review, use `inspect_citation` with the public evidence ID to check the retained document, passage or calculation. Use the returned file IDs in `analyze_python` for an independent calculation. Console downloads each saved calculation output through `GET /api/customization/runs/{id}/research-outputs/{evidenceId}/{outputId}`. Access follows the current grants for the original inputs. The evaluator's private workspace keeps separate records.

Within a project, `requirementId` links the same exact passage from the same source across versions. Editing the quoted text creates a new ID. A change in the surrounding goal, or in the reference or authorization for a reference rule, changes `requirementVersion` even if the quoted passage stays the same. Local labels such as `R1` and `C1` apply only to their own protocol and workspace.

### Interpreting the request

First separate obligations, preferences and permissions. For example, “Preserve leading zeros. Reuse the existing parser if practical. You may write a script” contains three different instructions.

| `record_assessment.conditions[].scope` | What the evaluator records |
| --- | --- |
| `required` | “Preserve leading zeros.” Give the condition a `kind` and a `method` that can establish or refute it. |
| `preference` | “Reuse the existing parser if practical.” This can inform the choice between satisfactory versions. |
| `permission` | “You may write a script.” The author has discretion to use one. |
| `context` | Background such as which team uses the report. |
| `diagnostic` | The evaluator's own suggestion, such as testing a lookup script. This stays private. |

For a user requirement, quote the source or select its lines in `passages`. Explain the interpretation in `description`. Only required conditions receive condition IDs for verification. Keep a conditional obligation required and quote the limiting text in `applicability`. The service checks the quotation against the user’s material. The evaluator is responsible for its interpretation. A missing tool cannot relax an obligation. Registered applicability stays fixed throughout this assessment.

### Choosing a check

Before measuring, inspect `capabilities` and each condition's `preflight` in `acceptance_state`. They describe observable facts, available tools and limits. A preflight provides no acceptance credit.

| Condition | Supporting evidence | What to check |
| --- | --- | --- |
| Behavior | `run_probe`, `compare_probe`, `repeat_probe`, or authorized development cases | Check the applicable findings and whether the inputs came from development, selection or a fresh trial. |
| Component or script | `inspect_component` reads the selected inventory, files or a comparison with an original. `probe_script` exercises a bundled Python or Node.js script offline. | Reading an original alone leaves the delivered component unchecked. A successful offline script run says nothing about its use during an answer. |
| Retained source | `inspect_citation` reads original material and recorded citations. The inventory contains the selected citation list. `check_evidence` verifies private research material. | Inspect the delivered citation when the user requires attribution. A privately located source alone establishes only what that source says. |
| Research during customization | `inspect_research` retrieves actual author activity. Pass `catalog: true` for successful plugin reads. | A download proves retrieval and a read proves access. Whether the author followed the material requires separate evidence. |
| Answer execution & recomputation | `inspect_records` retrieves inputs, answers, observed actions, checks, and references (with optional `conditionIds`). `recompute_records` and `read_calculation` run and revisit offline Python recomputations. | A generic command name can leave the exact invocation uncertain. Only actual execution output establishes program recomputation. |

An observation can support several relevant conditions. For a registered result, the service checks the version, links and observed subject. A request to consult a source and retain a citation needs separate research and source conditions even if both quote the same sentence. A read receipt records access. Whether the person understood or applied the rule is a separate question.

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

Inspect `acceptance.field.report.coverage` for counts of cases, inputs, repeats and pairs. `measured` identifies the cases measured on each side. Where present, `daily` identifies cases using the exact everyday wording. Review `reusedFiles` and `exceptions` alongside the underlying submissions.

Track the source of the input, when the criterion was written and which results influenced plugin edits or version selection. A reviewer can use known examples to investigate a failure. A new session alone cannot make those examples fresh.

For a claim about future orders, check which branches appeared, where the orders came from and how the operating conditions compare. An agent can explain why those cases matter. The service reports the measurements and known material reuse.

### Testing an error hypothesis

When a specific grading error matters, inspect the actual criterion and submission. A reviewer may attach `contrasts` alongside `origins` for that task. Each entry identifies a one-based requirement, the error under investigation, and the result it would produce on this input. No advance list of errors or quota of examples is required.

```json
{
  "contrasts": [{
    "requirement": 1,
    "hypothesis": "A numeric ID sort was implemented as a text sort.",
    "derivation": "The input contains 2 and 10. Lexical order puts 10 first.",
    "criterion": "@file:ids.txt",
    "changes": [{"path": "ids.txt", "replace": "10\n2\n"}]
  }]
}
```

For built-in file tasks with complete references, `changes` derives examples. For handwritten examples provide `controls` with the target `criterion` and refer to their one-based positions using `positive` and `negative` in the contrast. Check each recorded result against the simulated submissions. A rejection can be caused by another change to the same file.

| Status | Observation |
| --- | --- |
| `verified` | The criterion accepted the reference and rejected the isolated change. |
| `joint` | A combined check or simultaneous changes prevent isolating the cause. |
| `indistinguishable` | The two behaviors gave the same result on this input. |
| `unverified` | A result, link or source could not be confirmed. |
| `not_applicable` | The recorded finding excludes this check on this answer. |

These observations describe how a scorer responded to a specific example. A reviewer still needs to explain its relationship to the user requirement. A successful synthetic test cannot establish correctness of the real answer.

### Checking a recorded measurement

After grading, call [`check_evaluation_controls`](scoring.md#check-an-existing-measurement) with `comparison`, `version` and `tests` or eligible file `changes`. To compare two handwritten examples, identify the `criterion` and their `positive` and `negative` positions. Include `derivation` to explain the test. The `diagnosticOnly` result leaves the original grade intact and adds no input or repeat.

### Reading case measurements

For each entry in `evidenceReport.items`, inspect `readings` by side and attempt. `sourceRunId` and `executionId` identify the answer. Use `criteriaVersion` and `evaluationVersion` for the corresponding judgment. A reused answer, an ungraded observation, a missing submission and a disputed grade have different implications.

A case can improve on one requirement and regress on another. Compare both directions. For a reported defect, `assessment.reportedFailure` records the case ID, the two outcomes, comparability and the count of other inputs that both versions passed. Reproducing the reported fault and correcting that input leave broader behavior open.

## Grading and recording disagreements

### Before the answers are collected

Use built-in comparisons (`exact`, `rubric`, file `evaluators`) for straightforward cases, or pass an optional `scoring` plan directly to `run_probe` (or `add_probe`). Each criterion has a unique ID and can reference a registered behavior condition such as `C2`. Multiple criteria may address the same condition. Choose a deterministic comparison for a specified value or file and a model judgment for open-ended work. If a grading plan includes controls, check their actual outcomes. The absence of controls leaves the method untested on simulated answers. See [scoring methods and controls](scoring.md) and [file comparison rules](file-tasks.md).

Exact differences identify the first differing Unicode character or the end of the answer, including whitespace and trailing newlines. A whole-answer mismatch alone cannot identify which narrower requirement failed. Check the corresponding criterion or review its binding.

### After the answers are collected

Model grading uses anonymous answers. The grader cites answer lines for a judgment or reference lines for a suspected defect in a criterion. The service verifies that the cited lines exist. Their relevance still requires judgment.

To investigate an automated verdict, the acceptance agent can take any of the following steps.
- Inspect the raw submission, actions, and grading breakdown with `inspect_records`.
- Recompute independently in offline Python with `recompute_records` (and revisit saved calculations with `read_calculation`).
- Test the recorded grader against positive and negative examples with `check_evaluation_controls`.
- [Record the disagreement](field-study.md#recording-grading-disagreements) in `submit_assessment.disputes` with `cite` and `reason`. Include a `criterion` ID for a single finding or omit it for the whole answer. The original measurements remain available.

## Checking actual answers

Use `inspect_records` (passing `cites` and optional `sections` such as `["input", "answer", "actions", "check", "reference"]`, or `comparison` with optional `conditionIds`) to inspect the chosen version's saved answer, files, observed tools/service/environment actions, and check findings. A script that queries by `cites` can request `input`, `answer` and `actions`. Omitting `sections` in that script returns those three sections. A direct call with `cites` defaults to all five sections. Consult the underlying records as needed. The service checks references against the authorized submission without requiring any particular sequence of reads. Missing or ambiguous sequence numbers leave ordering unknown. Compare the recorded business effect with final measurements before deciding what succeeded.

For an independent calculation, call `recompute_records` with `cites` and Python `code`. The service runs the code in a fresh offline sandbox over verified copies of the selected answers. Revisit the result with `read_calculation`. The log distinguishes rejected calls, tool output and actual file access. A calculation provides evidence for the reviewer’s explanation. It changes neither the recorded verdict nor the number of measured inputs.

## Deciding when to stop

The reviewer can report directly once the available evidence supports an answer or exposes a gap. For optional checks, `record_assessment.results` and `submit_assessment.results` accept a judgment with its condition ID, status and reason. Use `limitations` to document uncertainty and `stopReason` to explain outstanding work.

For example, if the user permits exactly two inputs and both were used in development, cite those results and explain why they provide little evidence about new inputs. Use `submit_assessment.question` to pass an unresolved question to the user with the report. The locked review closes without waiting for an answer or initiating a repair.

## Recommending a version

For a short opinion, call `submit_assessment` with just `text`. The service records the reviewer as author. For several observations, use `findings`. Each entry needs an `area` and `text`. The reviewer can name the `target`, state a `condition`, describe a counterexample, cite evidence or leave a recommendation open. Opposing findings can coexist.

| Area | Optional judgment | Example |
| --- | --- | --- |
| `batch` | `assessment` can be `meets`, `violates` or `undetermined` | A delivered file loses leading zeros even though its filename passed the inventory check. |
| `reuse` | `action` can be `trial`, `use`, `avoid` or `defer` | Use the candidate for single orders and avoid it for batches. |
| `replacement` | `action` can be `replace`, `retain`, `split` or `defer` | Keep both versions for different kinds of order. |
| `permission` | Explain an access or operation concern in `text` | Permission to distribute the source is unclear. |

For example, a reviewer who notices an error on the second case could submit this report if the cited answer and criterion exist.

```json
{
  "findings": [
    {
      "area": "batch",
      "target": "candidate",
      "text": "Order 002 appears last in the output.",
      "evidence": [{"cite": "E2C", "criterion": "order"}]
    },
    {
      "area": "reuse",
      "condition": "Batches where sequence matters",
      "target": "candidate",
      "action": "avoid",
      "text": "One reordered batch is enough to rule out this use for now."
    }
  ],
  "limitations": ["The sample covers pickup and review only."]
}
```

Use an answer’s `cite` for the entire submission, or `{cite, criterion}` for a specific check. The service binds each reference to the authorized execution and available grading records. Use `originalRefs` with `kind` and `id` for a case, plan, material, component, source, delivery or recomputation. The service checks that the reference can be located. The reviewer is responsible for explaining what it establishes. No file-read count, exact quotation or sequence of tool calls proves understanding or changes an opinion.

Read each author's original wording and target in `opinions[]`. `supersededBy` and `rebuttedBy` identify corrections or objections. Inspect `notices`, unavailable references and relevant `counterexamples`. A same-case failure may have its own execution row. Failures on other tasks and under changed conditions require separate interpretation.

For measured changes, compare `assessment.paired` and `publicPairs` against the cases in `evidenceReport.pairedCases`. A reused answer can appear in several comparisons. Count actual model calls by their source run and execution ID. Check efficiency against the specified population, statistic, units and treatment of failures. Where the measurement is incomplete, the objective can remain unverified.

See [private research tools](research.md) and [interruption recovery](recovery.md) for workspace scope, external calls and persistence.

## Replaying saved decisions offline

From the repository root, run the following against a stopped service's database or a [restored backup](backup.md). Adjust `HG_CUSTOMIZATION_DIR` for a custom location.

```sh
data="${HG_CUSTOMIZATION_DIR:-$HOME/.local/share/harnessgrad/customization-v2}"
node customization/tools/replay-acceptance.ts "$data/customization.sqlite"
```

The tool reads completed independent runs, excluding simulated work, child comparisons and component removals tested in isolation. It consults saved observations without calling models or rerunning grading programs. It leaves the original database and packages unchanged.

Compare `fromSavedCoverage` and `fromEvidence`. The latter recomputes coverage from retained observations and excludes `summary-only` records, so totals can differ. `leadOpinionRecorded` and `reviewerOpinions` report whether a lead recommendation was recorded and how many reviewer findings were saved. Inspect `reports` and `issues` for inconsistent records and Console projection checks. Replay reports measurements and counts without generating fresh recommendations.

## Case validity and limits on conclusions

An answer can be correct on one input while a broader question remains open. For example, a case with one order can check its route without testing whether multiple orders stay in sequence. The reviewer records the limitation in `scopeLimits` and still checks the answer and scoring rules. The main agent decides whether to seek a more informative input. A completed observation counts as an execution. Its existence alone gives no credit for an unmeasured requirement.

The optional reasons distinguish a condition that did not arise, behavior that this case cannot distinguish, a missing measurement and a step already prompted. Goal line numbers are optional. If a reviewer marks a whole requirement as untested, claiming the same requirement in the coverage list triggers a correction. A wrong reference, an ambiguous task or a checker that accepts an invalid answer still needs a concrete issue. A limitation never clears one of those issues.

Public trial feedback and Console show the categories and verified goal positions. During independent review, the reviewer can read limitations in the check section of the record.
