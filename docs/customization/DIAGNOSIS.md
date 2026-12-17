# Designing and improving a candidate

The coordinator decides which observations would change its choice. It can start with a draft, try the starting version, ask a second Pi session to inspect an implementation or test a case that separates two possible explanations. In **Independent** mode it plans the public trials before seeing their outcomes. A separate evaluator plans [independent checks](EVIDENCE.md#planning-independent-cases).

## Choosing what to run

Public examples are numbered from 1 in the order they enter the trial. Candidate 0 is the starting version, including an installed baseline when specified. Other candidate numbers identify complete combinations in this run, including drafts.

| Goal | Agent action | Evidence available |
| --- | --- | --- |
| Write a draft first | Call `propose_candidate` before preparing a trial, or pass `test: false` when a public trial exists. | The service validates and saves the combination and returns its number. This call dispatches no trial. |
| Observe the starting version | Call `prepare_trial`. Include the public `plan` on the first call in **Independent** mode. | The service prepares or reuses example 1 and returns the starting answer and diagnostics when available. |
| Check a specified result or try an output | In **Specified** or **Trial**, the agent can call `prepare_trial({"baseline":false})` to prepare example 1 without running the starting version. | A candidate can satisfy a specified check on its own. The missing pair supplies no evidence of improvement. |
| Measure a saved candidate | After preparing the trial, call `check_candidate({"candidate":1})` with the desired number. | The service selects that combination, reuses completed public results and runs missing public cases. |

The baseline option applies to the first public case. Supplemental probes and retained checks can still run both versions. Calling `prepare_trial` again with its default settings can fill in the starting result. **Repair** and **Independent** require the starting trial. A public case plan also requires that first starting answer, so omit `baseline: false` when providing a plan.

## Planning public trials

Start from the user’s rules and ask which plausible mistakes would survive an ordinary example. For a dispatcher, a request with only one flag cannot distinguish a priority rule from a procedure that always uses the first flag. Two requests with both flags in opposite orders can separate those behaviors. If the procedure might depend on a keyword, try an ordinary paraphrase without that keyword. The necessary inputs depend on the task. These examples set no minimum for other runs.

Users can specify the scope and number of tests in the goal or [conversation](PROCESS.md#ask-a-question-or-change-the-requirements). The main agent submits a `plan` to `prepare_trial` that respects those limits and reserves time for revision and independent checks. A narrowly defined task may need only one input if the agent can explain its limits.

```json
{
  "plan": {
    "rationale": "Compare one ordinary request and both flag orders. Repeat one paraphrase on the selected version to check whether recognition varies without the usual keyword.",
    "items": [
      {
        "capability": "Route a single request",
        "purpose": "Use a pickup order with no competing flag.",
        "evidence": "Compare the assigned route and preservation of the order ID.",
        "category": "routine",
        "method": "paired",
        "count": 1
      },
      {
        "capability": "Apply routing priority",
        "purpose": "Include pickup and review in both possible mention orders.",
        "evidence": "Check whether reversing the mentions changes the assigned route.",
        "category": "targeted",
        "method": "paired",
        "count": 2
      },
      {
        "capability": "Recognize a pickup request",
        "purpose": "Describe collection at the counter without using the word pickup.",
        "evidence": "Check whether the selected version still applies the routing rule.",
        "category": "trigger",
        "method": "selected",
        "count": 1,
        "repeats": 1
      }
    ]
  }
}
```

The first public input belongs to the first group and uses `paired`. A user-supplied trial fills that first position. Each group names a capability, the input variation to try and the observation that would distinguish outcomes. Keep answers and private material out of the public plan. Use `routine` for ordinary work, `targeted` for a specific competing behavior, `exploratory` to investigate a less understood interaction, and `trigger` to check when a rule or component is invoked.

`count` is the number of distinct requests to the answering harness. A batch with ten records in one request counts once. A paired input calls for answers from both versions under the same check. A `selected` input checks the chosen version alone. Optional `repeats` specifies how many extra answers to request from the selected version per input. This example plans four distinct inputs and eight answers when comparing two versions. The repeat adds one answer and no new input. A [scoring plan](SCORING.md) separately defines how to grade an answer.

The service assigns IDs such as `P1` and `P2` in group order. Each `add_probe` with a `planId` requests the next distinct input in that group. Activate a candidate before requesting a `selected` group. For an existing case on a different version, use `check_candidate`. Early passes cannot reduce the initial counts.

When new evidence exposes an unplanned risk, use `add_probe` with an `addition` instead of a `planId`. Give the new group’s fields and a `reason` that explains the gap. For example, an implementation review might suggest that a second order inherits the first order’s route. A mixed batch could test that interaction. The review alone leaves it unmeasured.

## Observations and predictions

When `propose_candidate` or `check_candidate` tests a candidate, it returns a diagnosis for each completed public trial. A gain means the baseline failed and the candidate passed under the same check and grading version. A regression is a pass followed by a failure. A [scoring conflict](CONTRASTS.md#resolving-apparent-contradictions) makes the diagnosis uncertain. An execution-dependent check can distinguish two identical replies if the recorded calls differ in kind or status.

Trials without a reference answer, expected files or a scoring plan are ungraded. Missing component observations, nonzero command exits, unchanged outputs and missing files are clues. None proves what caused a failure.

Once the starting version has answered example 1, a proposal that immediately tests a new design needs a `hypothesis` outside **Trial** mode. The agent can omit it when saving a draft or working without a starting answer. Controlled removals and replacements use a separate comparison with a stated reason. For example, a warehouse dispatcher may have failed to prioritize review over pickup.

```json
{
  "hypothesis": {
    "candidate": 1,
    "examples": [2],
    "cause": "The pickup rule is evaluated before review.",
    "prediction": "Testing for review first should route mixed requests to review and preserve ordinary pickup."
  }
}
```

The cited version must have actually answered each cited public example. The source version defaults to the current candidate. Repeating an identical combination preserves its prior results and original hypothesis. A prediction remains a proposal even if the next run passes.

## Revising a small part of a component

Use `inspect_skill` and `read_skill_file` for a catalog original. Use `read_candidate` with a candidate number and component name for a saved version, including a draft. With no path it returns the instructions and the list of attachments. Supplying a path reads that file. Reading a version leaves the active candidate and its results unchanged.

The following fragment of a `propose_candidate` request corrects an inclusive threshold. Use a real catalog ID returned by inspection. Include the reason, any applicable hypothesis and the rest of the desired combination in the same proposal.

```json
{
  "edit": [{
    "from": "example/filter@1.0.0",
    "name": "project-filter",
    "summary": "Flag measurements equal to the stated limit.",
    "changes": [{"path": "scripts/screen.py", "before": "raw > limit", "after": "raw >= limit"}]
  }]
}
```

A catalog edit produces a new component with its own name and a reference to the original. For a local component, use its current name as `from` and omit `name`. Each fragment must match exactly once in the original file. Edits cannot overlap. An empty replacement removes a fragment. Editable content includes the body of `SKILL.md`, existing Python scripts under `scripts/`, reference files and templates. The original license, untouched files and dependency declarations stay in place. Declare newly invoked helpers with `requires`. Use `author` for a new file or a structural rewrite. Script validation and trial checks still apply.

When a hypothesis names a different previously tested candidate, testing the revision returns a `revision` comparison against that candidate alongside the baseline diagnosis. It pairs existing results for the same public examples. The agent can request missing measurements with `check_candidate`. Multiple simultaneous changes support a conclusion about the combination only.

## Independent review and probes

`review_implementation({"candidate":1})` requires at least one completed public trial for that candidate. A fresh Pi session with the configured customization model receives the goal, reference, harness, component contents, completed public results and any corresponding starting answers. A `focus` string can direct it to a specific risk. The only tool available submits a review. It cannot run scripts, see the writer's conversation or hypothesis, read a prior review, or inspect private evaluation cases. Findings must identify a real file in the submitted component.

An empty findings list carries no assurance of correctness. For each risk, the reviewer gives an input condition and two competing behaviors. The coordinator can refer to `review` and `finding` by their one-based numbers or define a contrast directly. The examples below use the second group of the public plan above. Omit `planId` when working without a plan.

```json
{
  "planId": "P2",
  "purpose": "Mention review before pickup on one work order.",
  "contrast": {
    "expected": "Review takes priority.",
    "alternative": "Pickup takes priority."
  }
}
```

With only a purpose, a separate session designs a public input. The main agent can supply a new `prompt`, including for tasks that produce files. With UTF-8 attachments, it can change the prompt or the files under the same paths while retaining the rest of the first public case. It can also declare a new set of `inputs`, requested output paths in `deliverables` and a `reply` requirement. For example, use `deliverables: []` for a text answer based on attachments. Binary tasks require user-supplied checks. A text probe can supply the exact request that exercises an ambiguous priority rule.

```json
{
  "planId": "P2",
  "purpose": "Mention pickup before review on one work order.",
  "prompt": "Route ticket 0072. Pickup requested. Flagged for review."
}
```

The main agent cannot set the probe's answer or grading rule. A separate session derives the expectation from the fixed input and business requirements. The two predictions stay with the main agent. An independent review checks the case before either harness runs. Use `check_candidate` to measure another version on that same case. Public trials remain separate from independent acceptance.

## Selecting a version

`finish` takes a candidate number and a reason. The selected version must have completed the first public trial and any other public cases supplied by the user. To select candidate 0 after skipping the starting trial, run `prepare_trial` first. A draft, an implementation review or a failed execution cannot satisfy this requirement. Selection starts the checks for the chosen policy. The [recommendation](EVIDENCE.md#deciding-when-to-stop) follows those checks.

Check `trialPlan.progress` for the selected version. If distinct inputs remain unmeasured, use `finish.stopReason` to explain why the remaining cases cannot be measured. Passing the first few cases supplies no evidence about the rest. The service runs any planned repeats after selection.

For an unplanned diagnostic in **Specified** mode, suppose candidate 2 ran an extra probe while candidate 1 only ran the original trial. The agent can use `check_candidate` to fill the gap on candidate 1. If the missing result would not change its choice, it can leave that risk open explicitly.

```json
{
  "candidate": 1,
  "reason": "The specified pickup request passed. Mixed pickup and review requests remain untested on this version.",
  "allowUnmeasuredProbes": true
}
```

This option only sets aside extra diagnostic cases without a verdict for the selected version. It preserves measured failures and uncertain verdicts. Console lists the separate cases under **Supplementary diagnostics not measured**. They remain public and ineligible for independent acceptance. See [how missing pairs affect comparisons](CONTRASTS.md#during-customization).

## Recovery

If a probe's answer derivation or review is interrupted, repeating the same purpose with unchanged inputs and materials continues from the saved step. A new input or changed requirements can require a fresh derivation. Pending and rejected drafts receive no score. The agent can choose another input or finish using existing results. A probe enters the public trial list only after review.

A failed public execution leaves a receipt in `executionHistory` and no verdict. The agent can inspect the failure, revise or switch candidates, or explicitly retry with `prepare_trial` or `check_candidate`. A harness or account problem that prevents answering pauses the run for recovery. A new request can incur charges.

The run snapshot records `baselineDiagnostics`, `diagnosticProbes`, `unmeasuredProbes` and `implementationReviews`, plus any `hypothesis` and `diagnostics` on each attempt. [Resuming](RECOVERY.md#after-an-interruption) restores public work for the main session. A pending selection can continue directly into evaluation. An unchanged candidate number and identical review context reuse the saved review. Changing the focus, implementation or completed public results triggers a fresh review. A failed or cancelled review produces no conclusion.
