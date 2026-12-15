# Comparing component choices

A plugin groups installable components. In a warehouse workflow, the procedure for reading a delivery note and the rules for classifying goods can belong to a single plugin. Removing just the rules tests whether the procedure alone produced the same results on the observed cases.

## During customization

The agent can use `list_plugins` to identify a whole published plugin and `search_skills` to find individual components. A session uses one catalog snapshot for listing, searching and proposing changes. A withdrawal can still prevent loading a package. `pluginIds` selects the published group in that snapshot. `catalogIds` selects individual entries. With `author` the agent can group new components under `authoredPlugin`, for example `{"name":"dispatch","version":"1.1.0"}`.

After a public trial, `compare_without` removes one named component. `compare_variant` can change several together. The agent identifies a tested candidate, explains what it wants to learn and supplies a list of removals, substitutions or both.

```json
{
  "candidate": 1,
  "reason": "Does the procedure still classify the same inputs without the routing rules?",
  "remove": ["routing-rules"]
}
```

The service checks both combinations against the same public tasks. A newly added probe can leave a gap in earlier comparisons. `check_candidate` runs the missing trial. A report pairs results by the full check, including its scoring instructions. A missing match is unresolved.

## In Console or the CLI

Open a delivered run and choose the component comparison. Keep, remove or substitute each component, inspect the remaining dependencies and start a separate run. The previous record stays intact. To repeat a removal from the command line, set `RUN` to the ID of the completed combination and run from the repository root.

```sh
node customization/src/cli.ts continue "$RUN" --input - --follow <<'JSON'
{"reuseSkill":true,"variant":{"remove":["routing-rules"]}}
JSON
```

For a substitution, set `variant.replace` to a list of objects with `name` and `catalogId`. Use the exact published ID of a different version or source with the same component name and kind. Required dependencies must still resolve, including any version pins. When removing a component, `pruneUnusedTools: true` also removes tools that lose their last consumer. Keep at least one component. The original baseline comparison already covers a run with no custom components.

The service freezes the chosen files before queueing. Both sides run again on the previous tasks with the same goal, reference, checks, scoring rules, harness version and configured model names. A new component proposal does not run during this comparison. Previously seen cases cannot establish fresh independent improvement. The report asks the user to review the result.

Console previews a change with `POST /api/customization/runs/:id/preview-variant`. The request body contains the same `variant` object as the comparison. The response lists the resulting component names in `components`. This check uses the current catalog and queues no work. Console discards stale previews after edits and offers a retry on failure. Submission checks the selection again. When changing and removing components together, pruning uses the replacement's dependencies and preserves tools with remaining consumers.

An in-session comparison only runs public tasks. Resuming it cannot expose private validation inputs. A separate comparison of a completed run also repeats its retained validation tasks privately. These are replays. If either side lacks a matching result, the report leaves that pair unresolved.

## Reading the result

For each case, compare the observed outcome, elapsed time and evidence of the changed components being read, loaded or invoked. A missing observation does not prove that a component was unused. A joint change measures the combination. A single run cannot separate a component effect from normal model variation. A later edit is a new version and needs its own comparison before attributing an effect to that edit.

Open a case from the report to compare the two answers. A loaded instruction, an explicit file read and a script call have separate labels. Script calls also retain the observed outcome when available. Identical text with opposite grades is a scoring conflict and leaves the pair unresolved. A previous public grade can be reused only for the same public check and identical text with consistent, definitive grades. The actor still runs. File outputs, private trials and delivery checks retain their own assessment.

### Interpreting a removal

Read the result in the direction of the change. If a case passes with both components and fails after removing the routing rules, the report records a loss. That pair favors keeping the rules for this case. If removing the rules also removed their only tool, the result applies to the two changes together. A comparison that changes only the recorded source while keeping the same deployed files and execution requirements gives no evidence for preferring one provider.

New reports record `scope` as `single`, `joint`, `sourceOnly` or `unchanged`. A single component may contain several changes. The trial cannot identify which edit inside that component mattered.

### Checking for variation

To repeat a comparison, open the **same starting run** and submit the same change again, or repeat the CLI command above with the original `RUN`. Each submission runs both combinations again. Reopening a result, resuming an interrupted run, rechecking an existing candidate in the same session and testing a reinstalled package add no repetitions. No automatic extra model calls are made.

When there is a matching earlier completed run, each case in the new report includes a `repeats` summary. The service matches the parent run, project, harness and version, model names and route, mode, evaluation policy, ordered component versions and content, case position, case kind and full check including grading rules. It counts the current pair once and leaves earlier reports intact. The counts are per complete task. Several rows in a single answer still produce one pair.

For example, removing the routing rules might cause two losses and one case where both versions pass across three runs of the same task. The report shows `loss: 2`, `bothPass: 1` and `varied: true`. The difference did not repeat every time. These counts cannot establish a cause, a probability of improvement or performance on new tasks.

The summary counts incomplete or uncertain pairs as `unresolved`. If identical text answers or identical file submissions receive contradictory grades on the same check, `scoringConflict` is true and all pairs affected by that contradiction count as unresolved. Only distinct, definitive paired outcomes set `varied`. File comparisons check the submitted paths, contents, encodings and extra file counts. Identical chat replies alone cannot establish a file scoring conflict.

Plugin discovery changes the order of results only for public, single-component comparisons with observed use of the exact pinned release under matching project rules, referenced material, model and runtime settings. A moving branch can point to new files by the time of the next search. Its import, activation and use history remains visible as context. Source changes alone and joint changes supply no individual wins. When repeated results vary or grades conflict, search keeps the provider order for those entries and explains the uncertainty.
