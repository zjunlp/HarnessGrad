# Customize a harness

1. **Develop for a domain.** Construct training and validation questions from domain sources or import prepared development questions. Use training evidence to edit the harness and choose compatible plugins, then compare candidates on validation questions. Freeze the adopted version with its validation measurements and plugin delivery records. The library ships two example packages and supports importing additional skills and MCP declarations for compatible runtimes. Domain references can accompany a skill. [Domain workflow](domain-customization.md) · [Plugin formats and examples](harness-plugins.md)
2. **Build the user interaction.** Pick a capability that a person can try and inspect. The Ocean Harness example shows the question, supporting sources and answer. A browser workbench can expose the inputs and outputs appropriate to another domain. [Ocean demo](../README.md#domain-customization) · [Workbench packaging](harness-plugins.md#package-a-plugin) · [PenguinHarness](https://github.com/Prism-Shadow/penguin-harness)
3. **Refine the harness during use.** Select feedback from a real session, inspect a proposed edit and compare the original and candidate where an appropriate check exists. The current local workspace supports selected project instructions. A new harness needs an adapter for its editable resources and a suitable check. [Test-time evolving](personal-evolution.md)

The standalone commands below let you work directly with the text files you select.

## Customization proposals

The customization command can generate an **unevaluated candidate** with the explicitly selected generic `text-edit-v1` stage. This stage requests a bounded set of exact replacements or additions to the existing text files you select. The former automatic method composition, memory-to-skill pass and instruction-refinement pass have been retired. Existing commands do not silently switch to a different algorithm: `propose` requires `--stage text-edit-v1`.

The command does not run tasks, score a candidate, modify your harness or publish anything. Independent personal text-edit workflows continue to use their own declared policies.

This page covers the standalone `inspect`, `collect`, `propose`, `review` and `patch`
commands. For data preparation, task execution, validation acceptance and recovery,
see the separate [`customize workflow` guide](domain-customization.md).

## Inspect a Harness

If the Harness has a `harness.json` manifest, inspect its declared components before selecting files:

```bash
harnessgrad customize inspect --root /path/to/harness
```

The command prints the declared identity, environment kinds and component-to-file map as JSON. It reads only the manifest, does not check whether listed files exist, and does not run the Harness or call a model. An empty component map means none were declared; it does not mean the Harness has no components. A manifest declaration is not evidence of runtime behavior or permission to modify a file. The root must be trusted, and the manifest must be bounded, valid JSON without links.

## Input

Create a JSON request containing at least one feedback item and one surface. Feedback must be categorized by the caller as `failure` or `success`; the command does not turn it into a numeric score. A request can include `skills`, `instruction`, or both.

```json
{
  "feedback": [{"id": "review-1", "kind": "failure", "text": "The task ended without running the project tests."}],
  "skills": {"skills/main.md": "Implement the requested change.\n"},
  "instruction": {"path": "prompt.md", "text": "Complete the requested task.\n"}
}
```

Skill keys must be relative Markdown paths under `skills/`. An instruction must be a separate relative path. Paths must use canonical POSIX spelling: empty, `.` and `..` segments, backslashes and colons are rejected for both input and candidate paths. Maximum request size is 2 MiB; proposal JSON is limited to 8 MiB so it can be read by review and patch. Duplicate JSON keys are rejected.

## Collect selected files

If the text already exists in a harness directory, `collect` reads only the files you name and prints the same request JSON. The feedback file is a JSON array, such as the `feedback` array above. This step is local and does not call a model.

```bash
harnessgrad customize collect --root /path/to/harness \
  --skill skills/main.md --instruction prompt.md \
  --feedback /path/to/feedback.json > /path/to/request.json
```

Repeat `--skill` for multiple files, or omit either `--skill` or `--instruction` when it is not needed. The selected root must be trusted; selected paths must be relative, regular UTF-8 files without symlinks or hard links. Limits are 64 files, 256 KiB per file and 1 MiB in total; the combined JSON must also fit the 2 MiB request limit. Changes to a selected file while it is read are rejected, but several files are not read as one atomic snapshot. Protect the generated request as you would the source and feedback it contains.

## Generate a candidate

Configure an OpenAI-compatible Chat Completions endpoint and run the command. The selected input text and feedback are sent to this endpoint; use only material you intend to share with it.

```bash
export HG_METHOD_BASE_URL='YOUR_EDITOR_ENDPOINT_URL'
export HG_METHOD_MODEL='YOUR_EDITOR_MODEL_NAME'
export HG_METHOD_API_KEY='YOUR_EDITOR_API_KEY'
harnessgrad customize propose --request /path/to/request.json --stage text-edit-v1 --max-calls 1
```

The command prints JSON containing the candidate files, a unified diff, feedback IDs, stage provenance, an input digest and observed model usage. `status: unevaluated` means no task or correctness test has been run. Redirect stdout to a file if you want to retain the proposal; review the diff before manually applying it. The proposal command reads the explicitly selected request file and does not overwrite it or the source harness.

The generic stage makes one logical model call and accepts at most four edits to selected existing files. Each edit has `path`, `old` and `new` strings: nonempty `old` must occur exactly once; an empty `old` appends text. The request keeps the selected feedback IDs in caller-owned provenance. It does not derive persistent memory or run a named RSI search method.

The retired `--with-memory` and `--refine-instruction` options return an error before a model is contacted. Saved proposals naming retired stages are not promoted or relabeled as generic text edits.

`--max-calls` limits logical model calls, not HTTP attempts: the shared transport can retry a call. The usage report records observed attempts and per-response token usage, keeping unavailable token counts as `null`. A limit, malformed input, oversized proposal, model error or invalid response ends the command without returning a partial candidate; stderr includes the observed usage so far. The model must return one JSON object with an `edits` array.

This interface does not automatically collect documents, create an environment, run validation or deploy a harness. It exposes the first reusable proposal path; the experiment workflow and its scoring protocol remain separate.

## Review consistency offline

Save the proposal output and check it against the original request without calling a model:

```bash
harnessgrad customize review --request /path/to/request.json \
  --proposal /path/to/proposal.json --root /path/to/harness
```

The command checks the input digest, selected surfaces, feedback IDs, stages and diff. Documents carrying retired method-stage or memory records are rejected. With `--root`, it also compares the selected original files to the request under the same file-count and byte limits as `collect`; without it, `source_check` is `not_checked`. It does not check the rest of the harness or whether new candidate paths already exist. The digest is not a signature: anyone able to change the request and proposal can recompute it. A consistent proposal is still unevaluated and requires human review and appropriate testing. No files are applied or modified.

To inspect which declared Harness components the changed paths touch, add `--components` together with `--root`:

```bash
harnessgrad customize review --request /path/to/request.json \
  --proposal /path/to/proposal.json --root /path/to/harness --components
```

This reads the root's bounded, non-linked `harness.json` and returns aggregate and per-path attribution from its component declarations. Paths without a matching declaration remain `unattributed`. This describes files touched, not observed component behavior, permissions or improvement. The manifest and selected files are read separately, not as an atomic snapshot.

## Export a patch

After reviewing a saved proposal, export its unified diff without modifying the Harness:

```bash
harnessgrad customize patch --request /path/to/request.json \
  --proposal /path/to/proposal.json --root /path/to/harness > /path/to/candidate.patch
# Use a separate copy of the Harness to try the candidate.
git -C /path/to/harness-copy apply --check /path/to/candidate.patch
git -C /path/to/harness-copy apply /path/to/candidate.patch
```

The copy must contain the same selected source files; `git apply --check` checks that the patch fits the copy. The export rechecks the selected source files and refuses new candidate paths that already exist or traverse symlinks. It also refuses new empty files, control characters in changed paths and text line formats that the generated unified diff cannot reliably represent. The root and its ancestors must be trusted. Checks are not an atomic snapshot and do not reserve paths; inspect the patch and recheck immediately before any manual application. Exporting or applying a patch does not evaluate the candidate.
