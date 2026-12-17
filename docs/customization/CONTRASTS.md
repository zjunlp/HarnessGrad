# Comparing component choices

A plugin groups installable components. In a warehouse workflow, the procedure for reading a delivery note and the rules for classifying goods can belong to a single plugin. Removing just the rules tests whether the procedure alone produced the same results on the observed cases.

## During customization

The agent can use `list_plugins` to identify a whole published plugin and `search_skills` to find individual components. A session uses one catalog snapshot for listing, searching and proposing changes. A withdrawal can still prevent loading a package. `pluginIds` selects the published group in that snapshot. `catalogIds` selects individual entries. With `author` the agent can group new components under `authoredPlugin`, for example `{"name":"dispatch","version":"1.1.0"}`.

After preparing a public trial, the agent can compare two saved combinations. `compare_without` removes one named component. `compare_variant` can change several together. The agent identifies the control candidate, explains what it wants to learn and supplies a list of removals, substitutions or both.

```json
{
  "candidate": 1,
  "reason": "Does the procedure still classify the same inputs without the routing rules?",
  "remove": ["routing-rules"]
}
```

The service first fills in missing public trials for the control, then tests the variant. It reuses completed results for the same combination. The report pairs results only when the full check and recorded grading version match. A revision linked by a [hypothesis](DIAGNOSIS.md#observations-and-predictions) can also compare two candidates using existing measurements.

A new public probe can leave one side of an earlier comparison unmeasured. That pair stays `unresolved`. Use `check_candidate` to fill the gap. If the agent [selects a version with an unmeasured probe](DIAGNOSIS.md#selecting-a-version), that test remains visible separately and earns no credit. A probe already measured on the selected version stays in the run even when another version has no result.

Check which versions the report compares. If **Specified** skipped the starting trial, candidates 1 and 2 can still be compared with each other. A gain over candidate 1 provides no evidence that candidate 2 improved on the unmeasured starting version. Likewise, a [planned case](DIAGNOSIS.md#planning-public-trials) with `method: "selected"` can establish how one version performed. Only matched measurements on both sides support a claim of relative improvement or regression.

## In Console or the CLI

Open a delivered run and choose the component comparison. Keep, remove or substitute each component, inspect the remaining dependencies and start a separate run. The previous record stays intact. To repeat a removal from the command line, set `RUN` to the ID of the completed combination and run from the repository root.

```sh
node customization/src/cli.ts continue "$RUN" --input - --follow <<'JSON'
{"reuseSkill":true,"variant":{"remove":["routing-rules"]}}
JSON
```

For a substitution, set `variant.replace` to a list of objects with `name` and `catalogId`. Use the exact published ID of a different version or source with the same component name and kind. Required dependencies must still resolve, including any version pins. When removing a component, `pruneUnusedTools: true` also removes tools that lose their last consumer. Keep at least one component. The original baseline comparison already covers a run with no custom components.

The service freezes the chosen files before queueing. Both sides run again on the retained tasks with the same goal, reference and scoring rules. Keep the original harness version, model names, endpoints, protocol and thinking levels for both models. Changing a thinking level blocks preview and submission even if the model name stays the same. Older runs with unrecorded levels remain readable. To compare those components, first reuse them in a new run to establish a baseline with recorded settings.

Console previews a change with `POST /api/customization/runs/:id/preview-variant`. The request body contains the same `variant` object as the comparison. The response lists the resulting component names in `components`. This check uses the current catalog and queues no work. Console discards stale previews after edits and offers a retry on failure. Submission checks the selection again. When changing and removing components together, pruning uses the replacement's dependencies and preserves tools with remaining consumers.

An in-session comparison only runs public tasks. A separate comparison of a completed run also repeats its retained validation tasks privately. After a criterion is withdrawn, only checks that can be separated from the faulty reference, scripts and controls can run again. A replay supplies no fresh independent evidence. The separate comparison always leaves the adoption decision at `review`, even if the changed combination passes every check.

## Reading the result

An assessment answers three questions separately. Older runs may lack these fields. Their archived verdicts remain unchanged.

| Question | What to inspect |
| --- | --- |
| Did the selected version meet the target? | `assessment.fulfillment` reports `met`, `unmet`, `unverified` or `notAssessed`. A valid result on a specified task still counts when the baseline judgment is inconclusive. Trials and standalone component comparisons make no overall fulfillment claim. |
| What changed relative to the starting version? | `assessment.comparison` records gains, losses, a mixture, a tie, an inconclusive comparison, a repeat or no comparison. `gains` and `losses` count tasks in each direction. One task can contain both a fix and a regression. `independentGains` counts the subset with an improvement on an independently checked requirement. |
| What evidence links the result to a component? | `assessment.contribution` is `observed` when a changed component was loaded, read or successfully invoked on an improved task. The observation can come from the starting side when a component was removed. Otherwise the report distinguishes unverified contribution, unchanged deployment and no comparison. |

Suppose an order was previously routed incorrectly. The new version fixes that order and both versions pass every independent check. The report can show that the target was met and that the known case improved, with zero independent gains. A separate recommendation describes the scope of any suggested trial. Installation and removal have their own [delivery checks](DELIVERY.md).

The per-case comparison uses the whole-task verdict. The run assessment also checks matched requirements when both answers have individual findings. For example, a candidate might fix routing and introduce an ordering error on the same batch. The pair can show `bothFail` while the assessment counts one gain and one loss. Each task counts at most once in each direction.

Only a user requirement about using a particular tool makes its execution a condition of success. Removing a distracting rule can help without a candidate-side tool call. Reading a shared component on both sides gives no evidence for the effect of the changed component. A confirmed read requires native expansion or a direct request for the installed path and a matching result containing the complete entry. A copy of the same text in an input file gives no such receipt. Compound shell commands may leave access unconfirmed.

For each case, compare the observed outcome, elapsed time and evidence of the changed components being read, loaded or invoked. A missing observation does not prove that a component was unused. A joint change measures the combination. A single run cannot separate a component effect from normal model variation. A later edit is a new version and needs its own comparison before attributing an effect to that edit.

Open a case from the report to compare the two answers. A loaded instruction, an explicit file read and a script call have separate labels. Script calls also retain the observed outcome when available. For a [local MCP component](SCRIPTS.md#reading-the-evidence), only a successful native tool call confirms use. Listing the tool, reading its instructions or running the server script directly leaves MCP use unconfirmed.

Identical public text can reuse a grade under the same check and grading version. File tasks, trace-dependent checks, private trials and delivery checks receive their own assessments.

### Resolving apparent contradictions

A scoring conflict occurs when a criterion sees the same inputs under the same grading rules but produces contradictory decisions or different measurements. This can happen even when both overall verdicts say “pass”. Check which evidence the criterion used.

- A text check sees the answer or the single file it targets. A change to another file cannot explain a different grade on that check.
- A file manifest check sees which requested files arrived and how many additional files arrived. Two identical chat replies can accompany very different submissions.
- A [Python criterion](SCRIPT-EVALUATION.md) can see the answer, declared output files and extra file count. Only a script with `trace: true` also receives the ordered execution kinds and statuses. Identical text can legitimately receive different grades for a requirement to execute a tool.

A conflict makes the pair inconclusive and blocks a positive [adoption recommendation](EVIDENCE.md). An unresolved grading dispute or a failed grading control also prevents a definitive comparison. A criterion marked `not_applicable` gives no credit. If the two sides differ in which criteria apply, the report leaves the overall comparison unresolved.

### Interpreting a removal

Read the result in the direction of the change. If a case passes with both components and fails after removing the routing rules, the report records a loss. That pair favors keeping the rules for this case. If removing the rules also removed their only tool, the result applies to the two changes together. A comparison that changes only the recorded source while keeping the same deployed files and execution requirements gives no evidence for preferring one provider.

New reports record `scope` as `single`, `joint`, `sourceOnly` or `unchanged`. A single component may contain several changes. The trial cannot identify which edit inside that component mattered.

Reordering project instructions changes the assembled instruction file. Reordering dependency declarations alone preserves the execution contract. Identical deployments and source-only changes produce `comparison: "repeat"`. The original task results remain visible, but different answers in those runs count as variation and supply no reason to switch versions.

### Checking for variation

An agent can plan extra answers to the same request during a run. The [case plan](PROCESS.md#read-the-case-plans) records `repeats` per input for the selected version only. These answers can reveal inconsistent behavior. They add no new input and supply no additional pair for the component comparison below.

To repeat a comparison, open the **same starting run** and submit the same change again, or repeat the CLI command above with the original `RUN`. Each new comparison runs both combinations again. Reopening a result, [resuming an interrupted run](RECOVERY.md#after-an-interruption), rechecking a candidate in the same session and testing a reinstalled package add no repetitions. A resume can complete missing calls. Calculating the repeat summary itself makes no model calls.

When there is a matching earlier completed run, each case in the new report includes a `repeats` summary. The service matches the parent run, project, harness and version, model names, route and thinking levels, mode, evaluation policy, ordered component versions and content, case position, case kind, full check and grading version. It counts the current pair once and leaves earlier reports intact. Several rows in a single answer still produce one pair.

For example, removing the routing rules might cause two losses and one case where both versions pass across three runs of the same task. The report shows `loss: 2`, `bothPass: 1` and `varied: true`. The difference did not repeat every time. These counts cannot establish a cause, a probability of improvement or performance on new tasks.

The summary counts incomplete or uncertain pairs as `unresolved`. A contradiction across runs sets `scoringConflict` and moves all affected pairs into the unresolved count for this summary. Only distinct, definitive paired outcomes set `varied`.

### Reading paired measurements

For each declared metric, `metrics` gives the values before and after the change. The signed difference is always `after − before`. For a metric with `direction: "lower"`, a negative difference favors the changed combination. The service keeps the units and directions separate and computes no overall score. A smaller error can accompany two failing verdicts if both versions still miss the required tolerance.

Each entry in `repeats.metrics` counts usable pairs for that criterion in `count` and excluded pairs in `unresolved`. Both values must be measured under matching metric definitions. An unavailable or disputed measurement contributes no value to the mean. Other valid measurements on the same task remain available.

For example, an error of 10 cm before removal and 5 cm afterwards gives a difference of −5 cm. A second run with 11 cm before and 14 cm after gives +3 cm. The mean difference is −1 cm, but the direction reversed. In Console, inspect the range (−5 to +3 cm) and sample standard deviation (about 5.66 cm) alongside the mean. One usable pair gives a difference but cannot estimate variation. The report describes the available runs without requiring a fixed number of trials or assuming statistical significance.

### How comparisons affect plugin discovery

Plugin discovery changes the order of results only for public, single-component comparisons with observed use of the exact pinned release under matching project rules, referenced material, model and runtime settings. A moving branch can point to new files by the time of the next search. Its import, activation and use history remains visible as context. Source changes alone and joint changes supply no individual wins. When repeated results vary or grades conflict, search keeps the provider order for those entries and explains the uncertainty.
