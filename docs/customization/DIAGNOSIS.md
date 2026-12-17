# Designing and improving a candidate

The coordinator decides which observations would change its choice. It can start with a draft, try the starting version, ask a second Pi session to inspect an implementation or test a case that separates two possible explanations. It can stop when the evidence supports a choice, report remaining gaps or ask the user to clarify a rule.

## Choosing what to run

Public examples are numbered from 1 in the order they enter the trial. Candidate 0 is the starting version, including an installed baseline when specified. Other candidate numbers identify complete combinations in this run, including drafts.

| Goal | Agent action | Evidence available |
| --- | --- | --- |
| Write a draft first | Call `propose_candidate` before preparing a trial, or pass `test: false` when a public trial exists. | The service validates and saves the combination and returns its number. This call dispatches no trial. |
| Observe the starting version | Call `prepare_trial`. | The service prepares or reuses example 1 and returns the starting answer and diagnostics when available. |
| Check a specified result or try an output | In **Specified** or **Trial**, the agent can call `prepare_trial({"baseline":false})` to prepare example 1 without running the starting version. | A candidate can satisfy a specified check on its own. The missing pair supplies no evidence of improvement. |
| Measure a saved candidate | After preparing the trial, call `check_candidate({"candidate":1})` with the desired number. | The service selects that combination, reuses completed public results and runs missing public cases. |

The baseline option applies to the first public case. Supplemental probes and retained checks can still run both versions. Calling `prepare_trial` again with its default settings can fill in the starting result. **Repair** and **Independent** require the starting trial.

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

An empty findings list carries no assurance of correctness. For each risk, the reviewer gives an input condition and two competing behaviors. The coordinator can submit `add_probe({"review":1,"finding":1})` using one-based numbers. It can also define a new contrast directly.

```json
{
  "purpose": "Include both pickup and review in one work order.",
  "contrast": {
    "expected": "Review takes priority.",
    "alternative": "Pickup takes priority."
  }
}
```

With only a purpose, a separate session designs a public input. The main agent can supply a new `prompt`, including for tasks that produce files. With UTF-8 attachments, it can change the prompt or the files under the same paths while retaining the rest of the first public case. It can also declare a new set of `inputs`, requested output paths in `deliverables` and a `reply` requirement. For example, use `deliverables: []` for a text answer based on attachments. Binary tasks require user-supplied checks. A text probe can supply the exact request that exercises an ambiguous priority rule.

```json
{
  "purpose": "Combine pickup and review on one work order.",
  "prompt": "Route ticket 0072. Pickup requested. Flagged for review."
}
```

The main agent cannot set the probe's answer or grading rule. A separate session derives the expectation from the fixed input and business requirements. The two predictions stay with the main agent. An independent review checks the case before either harness runs. Use `check_candidate` to measure another version on that same case. Public trials remain separate from independent acceptance.

## Selecting a version

`finish` takes a candidate number and a reason. The selected version must have completed the first public trial and any other public cases supplied by the user. To select candidate 0 after skipping the starting trial, run `prepare_trial` first. A draft, an implementation review or a failed execution cannot satisfy this requirement. Selection starts the checks for the chosen policy. The [recommendation](EVIDENCE.md#deciding-when-to-stop) follows those checks.

Suppose candidate 2 ran an extra probe while candidate 1 only ran the original trial. The agent can use `check_candidate` to fill the gap on candidate 1. If the missing result would not change its choice, it can leave that risk open explicitly.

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
