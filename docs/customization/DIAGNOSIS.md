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

## Revising a small part of a component

Use `inspect_skill` and `read_skill_file` for a catalog original. Use `read_candidate` with a candidate number and component name for a tested version. With no path it returns the instructions and the list of attachments. Supplying a path reads that file. Reading a version leaves the active candidate and its results unchanged.

The following fragment of a `propose_candidate` request corrects an inclusive threshold. Use a real catalog ID returned by inspection. Include the reason, hypothesis and the rest of the desired combination in the same proposal.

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

When a hypothesis names a previously tested candidate, the response includes a `revision` comparison against that candidate alongside the baseline diagnosis. It pairs existing results for the same public examples. The agent can request missing measurements with `check_candidate`. Multiple simultaneous changes support a conclusion about the combination only.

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

With only a purpose, a separate session designs a public input. The main agent can supply a new `prompt`, including for tasks that produce files. When the task has UTF-8 input files, it can supply new `inputs` under the original paths, a new prompt, or both. Supplying just one keeps the other part of the first public case. For example, a probe can supply the exact request that exercises an ambiguous priority rule.

```json
{
  "purpose": "Combine pickup and review on one work order.",
  "prompt": "Route ticket 0072. Pickup requested. Flagged for review."
}
```

The main agent cannot set the probe's answer or grading rule. A separate session derives the expectation from the fixed input and business requirements. The two predictions stay with the main agent. An independent review checks the case before either harness runs. Use `check_candidate` to measure another version on that same case. Public trials remain separate from independent acceptance.

## Recovery

If a probe is written but its reviewer fails to submit a verdict, the unscored draft stays with the run. Repeating the same purpose sends it back for review against current materials. The agent can also choose another input or finish using existing results. A rejected draft earns no credit. A pending probe never enters the comparison or package.

The run snapshot records `baselineDiagnostics`, `diagnosticProbes` and `implementationReviews`, plus `hypothesis` and `diagnostics` on each attempt. Public evidence remains available when the main session resumes. An unchanged candidate number and identical review context reuse the saved review. Changing the focus, implementation or completed public results triggers a fresh review. A failed or cancelled review does not produce a conclusion.
