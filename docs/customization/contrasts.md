# Comparing component choices

A plugin groups installable components. In a warehouse workflow, the procedure for reading a delivery note and the rules for classifying goods can belong to a single plugin. Removing just the rules tests whether the procedure alone produced the same results on the observed cases.

## During customization

The agent can use `list_plugins` to identify a whole published plugin and `search_skills` to find individual components. A session uses one catalog snapshot for listing, searching and proposing changes. A withdrawal can still prevent loading a package. `pluginIds` selects the published group in that snapshot. `catalogIds` selects individual entries. With `author` the agent can group new components under `authoredPlugin`, for example `{"name":"dispatch","version":"1.1.0"}`.

Use `list_candidates` to inspect saved versions. Version 0 is the starting installation. Set `baseCandidate` on `propose_candidate` to branch from any saved version. The default is the selected version. Use `retain` to keep components from the base and `take` to copy individual components from other versions. For example, the following proposal can combine two earlier drafts before testing them.

```json
{
  "baseCandidate": 1,
  "retain": ["read-note"],
  "take": [{"candidate": 2, "name": "classify-goods"}],
  "reason": "Check the interaction between reading and classification.",
  "test": false
}
```

A component taken from another version replaces the same name in the base. A second source for the same name is ambiguous and rejected. The proposed combination must satisfy the usual dependency, permission and harness checks. Each version records its edit base, removed names and the source and resulting component digests. The source versions stay intact. Repeating an existing combination reuses its version. Use `hypothesis.candidate` to specify the tested version behind a prediction independently of the edit base.

Pass `candidate` and `control` to `list_candidates` to compare recorded trials without switching versions or dispatching work. In Console, select two versions to inspect component origins, the proposed explanation, fixes, regressions and changes in recorded actions. Missing or conflicting evidence stays separate. Recorded counts cannot establish causality. See [project experiment notes](memory.md) for the agent’s interpretation.

After preparing a public trial, the agent can compare two saved combinations. `compare_variant` can change one or more components. The agent identifies the control candidate, explains what it wants to learn and supplies a list of removals, substitutions or both.

```json
{
  "candidate": 1,
  "reason": "Does the procedure still classify the same inputs without the routing rules?",
  "remove": ["routing-rules"]
}
```

The service first fills in missing public trials for the control, then tests the variant. It reuses completed results for the same combination. The report pairs results only when the full check and recorded grading version match. A revision linked by a [hypothesis](diagnosis.md#observations-and-predictions) can also compare two candidates using existing measurements.

### Testing a bare harness

When the starting version has plugins, the author can call `compare_variant` after `prepare_trial` with the following arguments.

```json
{"candidate":0,"bare":true,"reason":"Can the installed harness handle the current rules with all components disabled?"}
```

Version 0 still uses the starting installation. The service assigns a positive candidate number to the bare harness. Use that number with `check_candidate` or `finish` to test or submit it for the same review as any other candidate. The candidate records the disabled components in `lineage.removed`. The comparison report records the measured differences. If the starting installation already has no components, use 0 directly.

Set `bare: true` in `compare_variant` to remove the final component or clear an entire combination. Omitting `remove` in a bare variant disables every component. An explicit removal list must leave zero components after any requested pruning. Replacements and empty plugin proposals are invalid for this operation.

A completed run uses `versionKind` to distinguish `baseline`, `bare` and `bundle`. Both `baseline` and `bare` can finish at `stage: "unchanged"` without producing a ZIP. Only the bare candidate has a positive `selectedAttempt` and `skills: []`. Selecting 0 retains the starting configuration. A recommendation leaves the project selection intact. Choose **Use bare harness** in Console or [explicit CLI selection](cli.md#选用裸底座) (`select <id> --bare`). HTTP clients post `bare: true`, `expectedReview` and `expectedSelection` to `/api/customization/runs/{id}/activate` to make the tested bare harness the project default.

A new public probe can leave one side of an earlier comparison unmeasured. That pair stays `unresolved`. Use `check_candidate` to fill the gap. If the agent [selects a version with an unmeasured probe](diagnosis.md#selecting-a-version), that test remains visible separately and earns no credit. A probe already measured on the selected version stays in the run even when another version has no result.

Check which versions the report compares. A gain over candidate 1 cannot establish that candidate 2 improved on an unmeasured starting version. A [single-version trial](diagnosis.md#choosing-what-to-run) can establish how one version performed. Relative improvement requires matched measurements.

## In Console or the CLI

Open a delivered run and choose the component comparison. Keep, remove or substitute each component, inspect the remaining dependencies and start a separate run. The previous record stays intact. To repeat a removal from the command line, set `RUN` to the ID of the completed combination and run from the repository root.

```sh
node customization/src/cli.ts continue "$RUN" --input - --follow <<'JSON'
{"reuseSkill":true,"variant":{"remove":["routing-rules"]}}
JSON
```

For a substitution, set `variant.replace` to a list of objects with `name` and `catalogId`. Use the exact published ID of a different version or source with the same component name and kind. Required dependencies must still resolve, including any version pins. When removing a component, `variant.pruneUnusedTools: true` also removes tools that lose their last consumer. To compare the entire delivered installation with a bare harness, submit `{"reuseSkill":true,"variant":{"bare":true}}` via the CLI. The preview endpoint returns `versionKind: "bare"`, an empty `components` array and the disabled component names in `removed`.

The service freezes the chosen files and locks `closingCutoffSequence` at submit time before queueing, so follow-up messages are preserved for a new run instead of mutating or cancelling the fixed comparison. Both sides run again on the commissioned development tasks with the same goal, reference and scoring rules. Keep the original harness version, model names, endpoints, protocol and thinking levels for both models. Changing a thinking level blocks preview and submission even if the model name stays the same. If either thinking level is missing, reuse the components in a new run to establish a baseline with recorded settings before comparing them.

Preview and submission check the environments required for the retained cases. If a registered environment changes, restore the matching environment before running the comparison.

Console previews a change with `POST /api/customization/runs/:id/preview-variant`. The request body contains the same `variant` object as the comparison. The response lists the resulting component names in `components`. This check uses the current catalog and queues no work. Console discards stale previews after edits and offers a retry on failure. Submission checks the selection again. When changing and removing components together, pruning uses the replacement's dependencies and preserves tools with remaining consumers.

In-session comparisons use public trials. A separate component comparison replays the specified scope from the parent run. Check the assigned versions, repetitions and actual executions for each task. Reviewing a contrast leaves project selection unchanged.

## Reading the result

An assessment answers four questions separately.

| Question | What to inspect |
| --- | --- |
| Did each version meet the target? | `assessment.fulfillment` describes the tested version and `assessment.baseline` describes the starting version. Each reports `met`, `unmet`, `unverified` or `notAssessed`. A valid result on a specified task still counts when the baseline judgment is inconclusive. Trials and standalone component comparisons make no overall fulfillment claim. |
| What changed relative to the starting version? | `assessment.comparison`, `gains`, `losses` and `paired` describe measured differences and scope. Check each pair for reused answers and changed conditions. |
| Did answering cost less time or fewer model requests? | [`assessment.efficiency`](#comparing-answer-costs) reports the two measurements separately. A predeclared objective lets the service compare a saving with the requested threshold. The author explains its significance. |
| What evidence links the result to a component? | `assessment.contribution` is `observed` when a changed component was loaded, read or successfully invoked on an improved task. The observation can come from the starting side when a component was removed. Otherwise the report distinguishes unverified contribution, unchanged deployment and no comparison. |

Suppose an order was previously routed incorrectly. If the new version handles that order correctly, inspect `assessment.reportedFailure` for both outcomes and comparability. Use the [opinions and their evidence](evidence.md) to judge the effect on other orders. Installation and removal have their own [delivery checks](delivery.md).

The per-case comparison uses the whole-task verdict. The run assessment also checks matched requirements when both answers have individual findings. For example, a candidate might fix routing and introduce an ordering error on the same batch. The pair can show `bothFail` while the assessment counts one gain and one loss. Each task counts at most once in each direction.

Only a user requirement about using a particular tool makes its execution a condition of success. Removing a distracting rule can help without a candidate-side tool call. Reading a shared component on both sides gives no evidence for the effect of the changed component. A confirmed read requires native expansion or a direct request for the installed path and a matching result containing the complete entry. A copy of the same text in an input file gives no such receipt. Compound shell commands may leave access unconfirmed.

For each case, compare the observed outcome, elapsed time and evidence of the changed components being read, loaded or invoked. A missing observation does not prove that a component was unused. A joint change measures the combination. A single run cannot separate a component effect from normal model variation. A later edit is a new version and needs its own comparison before attributing an effect to that edit.

Open a case from the report to compare the two answers. A loaded instruction, an explicit file read and a script call have separate labels. Script calls also retain the observed outcome when available. For a [local MCP component](scripts.md#reading-the-evidence), only a successful native tool call confirms use. Listing the tool, reading its instructions or running the server script directly leaves MCP use unconfirmed.

For grade reuse, check the method, target and evidence visible to that criterion. An unchanged reply alone cannot establish that a file, trace or comparison still matches. [Reused grades](scoring.md#interpret-a-result) retain their original provenance.

### Comparing answer costs

The main agent can document a user's numeric requirements with `record_requirements`. Check scope, unit, timing, statistic and treatment of failures against the stated terms. For example, the following request assumes the user explicitly set both quoted targets for all inputs and included failures.

```json
{
  "efficiency": [
    {
      "metric": "durationMs", "role": "objective", "comparison": "selected",
      "scope": "all", "unit": "inputs", "window": "answer", "includeFailures": true,
      "quote": "Each answer must finish in one second.",
      "statistic": "each", "normalized": {"value": "1", "unit": "seconds"},
      "rationale": "Check the entire answer execution on every attempt, including retries and incorrect answers."
    },
    {
      "metric": "requests", "role": "objective", "comparison": "paired",
      "scope": "all", "unit": "inputs", "window": "answer", "includeFailures": true,
      "quote": "Reduce average requests per answer by at least 20%.",
      "statistic": "mean", "normalized": {"value": "20", "unit": "percent"},
      "rationale": "Compare mean model calls during each version's first answer to the same inputs, including failures."
    }
  ]
}
```

The service checks the quote against the original goal. It uses only the declared decimal and unit for arithmetic. The main agent can record multiple limits on the same metric. For a duration, use `ms` or `seconds`. For a request count, use `requests`. A `paired` comparison also accepts `percent`. In a paired comparison `objective` specifies the minimum decrease and `tradeoff` the maximum increase. A `selected` limit checks the tested version on its own and conveys no relative improvement.

The duration is elapsed time for the full answer execution. Request counts cover the answering model. Planner and grading requests have separate records. A missing counter stays unknown. A criterion about a time printed in a business report requires its own evaluation.

| Statistic | Sample and calculation |
| --- | --- |
| `mean` | Arithmetic mean of first answers. A percentage uses the starting mean as denominator. |
| `percentile` | Sorted first answers on each side, with rank rounded up. For P95 supply `percentile: 95`. |
| `each` | Check each attempt, including repeats. A known violation remains visible even if another attempt is missing. |
| `unsupported` | Record the limitation in `rationale`. The requested measure stays unverified. |

A `scope` can cover all inputs, specified tasks, development or review, or a list of case IDs. Check the timing window and population before drawing a conclusion. For an unclear window choose `unknown`. Omit `includeFailures` if the user left failure handling unclear. A missing measurement or a zero percentage denominator may leave the target unresolved.

When dispatching a development trial covered by a measurable answer cost target, the service requests a new execution for each side being measured. A paired target needs both sides. A limit on one named side still allows reuse on the other. Before selection, either side may become the selected version. The target itself does not schedule a trial. Use `fresh: true` to require a new answer even for a quantity request without a cost target. Resuming an interrupted operation uses its existing receipt.

The portable result reports `samples` and `selected` for a single version or `pairs`, `before`, `after` and `delta` for paired aggregates. Per-attempt checks show `violations` and the highest value for a single version. Read `missing` and `excluded` alongside the measured population. Without a registered target, any paired averages are observations. Private source passages, reasoning and case identifiers stay outside the portable result.

The task verdict, requirement changes and efficiency results remain separate. Saving time cannot excuse a failed requirement or a regression. The [delivery checks](delivery.md) report whether the tested version can be reinstalled and run successfully.

### Resolving apparent contradictions

A scoring conflict occurs when a criterion sees the same inputs under the same grading rules but produces contradictory decisions or different measurements. This can happen even when both overall verdicts say “pass”. Check which evidence the criterion used.

- A text check sees the answer or the single file it targets. A change to another file cannot explain a different grade on that check.
- A file manifest check sees which paths were collected and how many entries were omitted. A fixed list also has an exact path requirement. Two identical chat replies can accompany very different submissions.
- A [Python criterion](script-evaluation.md) can see the answer, collected output files and the count of omitted entries. Only a script with `trace: true` also receives the ordered execution kinds and statuses. Identical text can legitimately receive different grades for a requirement to execute a tool.

A conflict, open dispute or invalid control limits the judgments that rely on it. A whole-answer comparison needs settled results on both comparable first submissions. A disputed repeat alone leaves those first answers intact. Check the separate stability record. A criterion marked `not_applicable` gives no credit. Differences in applicability can leave a comparison unresolved.

### Interpreting a removal

Read the result in the direction of the change. If a case passes with both components and fails after removing the routing rules, the report records a loss. That pair favors keeping the rules for this case. If removing the rules also removed their only tool, the result applies to the two changes together. A comparison that changes only the recorded source while keeping the same deployed files and execution requirements gives no evidence for preferring one provider.

New reports record `scope` as `single`, `joint`, `sourceOnly` or `unchanged`. A single component may contain several changes. The trial cannot identify which edit inside that component mattered.

Changing a provider can update its digest in every dependent component. Installation still enforces those pins. The comparison counts the provider change once and tracks edits to the consumers' own requirements separately. Reading an unchanged instruction or calling a different, unchanged script gives no evidence of using the changed script. Discovery feedback counts a pair of public submissions once even when inspected in both directions.

Reordering project instructions changes the assembled instruction file. Reordering dependency declarations alone preserves the execution contract. Identical deployments and source-only changes produce `comparison: "repeat"`. The original task results remain visible, but different answers in those runs count as variation and supply no reason to switch versions.

The independent reviewer can inspect both submissions and explain the variation. Use `defer` for a replacement decision when the two installations are identical.

### Checking for variation

For additional answers in one commission use [repeat requests](diagnosis.md#repeating-and-reviewing-a-public-answer). Compare first answers and repeats separately. To repeat a component comparison, open the same parent run and submit the same change again.

Use the recorded parent, exact component releases, harness, model, inputs, grading and execution conditions to decide which earlier results are comparable. Each run retains its own outcomes. Inspect linked failures alongside the original advice. To investigate variation across runs, open the corresponding earlier executions and check for reused answers.

### Reading paired measurements

For each declared metric, `metrics` gives the values before and after the change. The signed difference is always `after − before`. For a metric with `direction: "lower"`, a negative difference favors the changed combination. The service keeps the units and directions separate and computes no overall score. A smaller error can accompany two failing verdicts if both versions still miss the required tolerance.

For example, moving from 10 cm to 5 cm error gives a difference of −5 cm. Moving from 11 cm to 14 cm on another run gives +3 cm. Include both outcomes when assessing the change.

### Checking a plugin's history

Discovery lists the releases found for the current query, their sources and available details. Check `recall_project` for earlier trials of a specific version, along with corrections, counterexamples and the surrounding combination. A package result alone provides little evidence about the effect of one component.
An identical deployment can produce different answers. Both submissions remain available, and the assessment records a repeat. The versions are identical, so a changed outcome does not establish a benefit from switching.
