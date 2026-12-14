# Investigating a failed trial

The coordinator can observe a trial, propose a change, ask a second Pi session to inspect the implementation, and test a distinguishing case. The agent chooses when to request review and extra trials. The agent can select a version or ask the user to clarify a requirement as soon as it has enough evidence.

## Observations and predictions

Public examples are numbered from 1 in the order they enter the trial. Candidate 0 is the starting version, including an installed baseline when specified. Other candidate numbers identify complete combinations in this run.

`prepare_trial` returns baseline diagnostics. `propose_candidate` and `check_candidate` return a diagnosis for each completed public trial of that candidate. A gain means the baseline failed and the candidate passed on the same example. A regression is a pass followed by a failure. Other outcomes keep the trial verdict. Trials with no target or file check are ungraded. Missing component observations, nonzero command exits, unchanged outputs and missing files are clues. None proves what caused a failure.

The agent submits a hypothesis with `propose_candidate` before testing a new design. It is optional for trial-only runs. Controlled removals and replacements use a separate comparison with a stated reason. For example, a warehouse dispatcher may have failed to prioritize review over pickup.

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

## Independent review and probes

`review_implementation({"candidate":1})` starts a fresh Pi session with the configured customization model. A `focus` string can direct it to a specific risk. The reviewer receives the goal, reference, harness, component contents and paired public results for the requested version. The only tool available submits a review. It cannot run scripts, see the writer's conversation or hypothesis, read a prior review, or inspect private evaluation cases. Findings must identify a real file in the submitted component.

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

Only the input condition in `purpose` is forwarded as the probe request. The task author receives neither competing behavior. The baseline and current candidate run the new public case. Use `check_candidate` to measure another version on that same case. These trials remain separate from independent acceptance.

## Recovery

If a probe is written but its reviewer fails to submit a verdict, the unscored draft stays with the run. Repeating the same purpose sends it back for review against current materials. The agent can also choose another input or finish using existing results. A rejected draft earns no credit. A pending probe never enters the comparison or package.

The run snapshot records `baselineDiagnostics`, `diagnosticProbes` and `implementationReviews`, plus `hypothesis` and `diagnostics` on each attempt. Public evidence remains available when the main session resumes. An unchanged candidate number and identical review context reuse the saved review. Changing the focus, implementation or completed public results triggers a fresh review. A failed or cancelled review does not produce a conclusion.
