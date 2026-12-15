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

Console previews a change with `POST /api/preview/runs/:id/preview-variant`. The request body contains the same `variant` object as the comparison. The response lists the resulting component names in `components`. This check uses the current catalog and queues no work. Console discards stale previews after edits and offers a retry on failure. Submission checks the selection again. When changing and removing components together, pruning uses the replacement's dependencies and preserves tools with remaining consumers.

An in-session comparison only runs public tasks. Resuming it cannot expose private validation inputs. A separate comparison of a completed run also repeats its retained validation tasks privately. These are replays. If either side lacks a matching result, the report leaves that pair unresolved.

## Reading the result

For each case, compare the observed outcome, elapsed time and evidence of the changed components being read, loaded or invoked. A missing observation does not prove that a component was unused. A joint change measures the combination. A single run cannot separate a component effect from normal model variation. A later edit is a new version and needs its own comparison before attributing an effect to that edit.

Open a case from the report to compare the two answers. A loaded instruction, an explicit file read and a script call have separate labels. Script calls also retain the observed outcome when available. Identical text with opposite grades is a scoring conflict and leaves the pair unresolved. A previous public grade can be reused only for the same public check and identical text with consistent, definitive grades. The actor still runs. File outputs, private trials and delivery checks retain their own assessment.
