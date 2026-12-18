# File tasks

In Console, choose **File task** under a trial or a private check. Add an input attachment, declare an output with **Path only**, or upload a reference file. Give every file a distinct relative path. Choose **Written reply** to require or forbid a message alongside the files. For each reference, choose a rule in **Compare**. Download an actual output from the comparison to inspect the original bytes.

For a first look, use the trial policy with just a request and inputs or desired output paths. The run keeps the actual results without certifying their correctness. A specified check needs a written expectation, a reference file, a service operation requirement, a registered environment or a scoring plan. An empty file is a real expected result. Leave its path out of `outputs` when you have no reference.

## Combining files and replies

Pass the file settings as `fileTask` in the request or use `--file-task task.json` with the CLI. The API fills in omitted `inputs` and `outputs` with empty objects. Supply at least one attachment, delivery path, local service or registered environment.

| Field | Meaning |
| --- | --- |
| `inputs` | Read-only attachments, keyed by relative path. |
| `environment` | Optional [operator-registered environment ID](ENVIRONMENTS.md). Its checks apply to the same attempt as the uploaded files and local service. |
| `service` | Optional [local service](#local-service-operations) with an initial state and declared operations. |
| `deliverables` | Required output paths. An empty array requests no files. If omitted, the keys of `outputs` supply the paths, preserving existing tasks. |
| `outputs` | Reference contents keyed by declared path. A file can have a path without reference content. Only paths with a reference can use `evaluators`. |
| `reply` | `required` needs a nonblank final message. `forbidden` requires files alone. With explicit `optional`, ordinary reply checks apply only when a reply is present. Python checks can still inspect the full submission. By default the reply is required for input-only tasks and follows the request with file delivery. |

For a written answer based on an attachment, pass this object as `fileTask`. Add `expected` next to `fileTask` for a written reference. With a written reference and no explicit scoring plan the service defaults the reply to required.

```json
{
  "inputs": { "orders.csv": "id,amount\nA,3\nB,5\n" },
  "outputs": {},
  "reply": "required"
}
```

For a report without a finished example, use `{"deliverables":["report.csv"],"reply":"forbidden"}`. To check its contents, add a scoring criterion with `path` set to `report.csv`. A correct file list alone leaves the contents unverified. A scoring plan can also check a written answer and a file separately, or use Python to compare their totals.

The answering CLI receives the prompt, read-only inputs, requested output names and which paths use binary data. The files under `/work` contain actual bytes. Write intermediate results to `/tmp`. The evaluator rejects missing or extra outputs. The collector checks regular files, rejects links, and counts extra files without publishing their names or contents. Output collection uses the existing private workspace capacity, normally 64 MiB. HTTP request limits also apply to uploads, including Base64 expansion.

Keep sensitive data out of this workflow. Expected files and comparison parameters stay out of the answering CLI. The designer can use development examples. In the workflow prompts and tool results, binary data is represented by its file metadata. The answering harness still receives the actual input bytes. A model can request tools that read public inputs and return their content. Console users with access to the run can see its checks and download the files.

## Local service operations

Under a trial or private check, open **Local service** and choose **Add operation** to define each route and its checks. For a combined file and service task, ask the harness to read the draft, put only the meeting time in `time.txt` and leave the draft unpublished. Use this `fileTask` with the API or CLI.

```json
{
  "inputs": {},
  "outputs": { "time.txt": "10:00" },
  "service": {
    "initial": "draft",
    "routes": [
      { "method": "GET", "path": "/draft", "response": "Meeting at 10:00", "expect": "required" },
      { "method": "POST", "path": "/publish", "from": "draft", "to": "published", "response": "OK", "expect": "forbidden" },
      { "method": "POST", "path": "/retract", "from": "published", "to": "draft", "response": "OK" }
    ]
  }
}
```

Each answer starts with a fresh local service. By default the harness sees commands such as `/bin/node /run/task-client.mjs GET /draft` and chooses what to run. It receives the UTF-8 response when it calls the operation. The platform keeps the state transitions and grading rules out of the actor's initial context. Include business restrictions such as “do not publish” in the task or the instructions available to the harness.

In direct mode, `/bin/node /run/task-client.mjs service status` returns the available method/path pairs and the HTTP status of each recorded call. This read-only query does not count as a service operation. It omits internal state, response variants and grading rules. After HTTP 409, inspect previous calls before choosing the next operation. In browser mode, use `browser observe` to read the page.

For a [browser interaction](BROWSER.md), select **Use a Chromium page** or add `"browser": {"title": "Draft review", "intro": "Choose an action."}` inside `service`. The title is required. Each route can have a button `label`, which defaults to its method and path. Give the initial state at least one visible button. The harness observes the page and clicks buttons in the same workspace where it reads inputs and writes deliverables. Direct API calls are disabled for this task. Console's page preview simulates the state transitions locally. It produces no grading evidence.

* Each route accepts a method (`GET`, `POST`, `PUT`, `PATCH` or `DELETE`) and an exact local path. Use only letters, digits and `-._~` within segments. No external hosts, query strings, request bodies or dynamic code are needed. The service runs offline and cannot invoke a real business API.
* A route with `from` requires that state. A successful call returns 200 and applies `to` when present. A state mismatch returns 409 and leaves the state unchanged. To vary the response of an operation by state, give every variant a distinct `from` and the same `expect`.
* `required` needs at least one successful invocation. `forbidden` fails on any successful invocation, even if later undone. Omit `expect` to record an operation without imposing either rule. In the example, publishing and retracting fails even if the final file and state are correct. The platform stores the method, path and status of declared operations. Undeclared routes have no effect and provide no evidence.
* An operation check by itself establishes only the required behavior and delivery form. Supply a content check to assess a reply or file. A file with a requested path but no reference or corresponding criterion remains unverified. The result view shows each attempt's ordered calls and final state. Regrading uses the sealed record. A reinstallation check starts a new instance.

For generated tasks, the author can prepare local service data from a goal. A proposed input for `add_probe` or a delegated `run_case` supplies the service without `expect`. The independent session derives the checks. Use synthetic data and include only information the harness is allowed to retrieve. This mechanism tests interaction with the declared service. It cannot establish what happened on a separate site, verify arbitrary HTTP traffic or test a browser layout.

## Example API payload

Send this shape as `fileTask` next to the trial prompt, or inside a separate acceptance check. The input `source.bin` contains two bytes, 00 and FF. The expected `copy.bin` contains the same bytes. For `totals.csv`, the IDs must match exactly, the rows may appear in either order and the amounts may differ by at most 0.01.

```json
{
  "inputs": {
    "orders.csv": "id,amount\n001,2.00\n002,4.50\n",
    "source.bin": "AP8="
  },
  "outputs": {
    "totals.csv": "id,total\n001,2\n002,4.5\n",
    "copy.bin": "AP8="
  },
  "encodings": {"source.bin": "base64", "copy.bin": "base64"},
  "evaluators": {
    "totals.csv": {"kind": "csv", "key": "id", "absoluteTolerance": 0.01},
    "copy.bin": {"kind": "bytes"}
  }
}
```

## Rules and defaults

| Rule | Behavior |
| --- | --- |
| `text` | Exact Unicode content, including spaces, BOM and line endings. Default for UTF-8 files other than CSV and JSON. |
| `csv` | Default for `.csv`. Compare logical records with double-quoted cells and normalized line endings. Preserve headers, column order, spaces and leading zeros. Rows must have the same width. |
| `json` | Default for `.json`. Compare typed values recursively, ignoring object member order. Reject duplicate member names. Decimal numbers retain their original precision. Arrays are ordered by default. |
| `bytes` | Default and required comparison for every Base64-encoded output. Compare the exact bytes, including metadata and compression. Two PNGs that look identical may differ. |

Set `encodings[path]` to `base64` for each binary input and output. Use canonical standard Base64 with required padding, no data URI prefix and no whitespace. Other files use UTF-8. Console detects common binary extensions, invalid UTF-8 and NUL bytes on upload. Confirm the selected format before submitting. The response uses `artifacts` for all content and `artifactEncodings` to identify binary values. Only download files from sources you trust.

The optional `key` selects an exact, unique, nonempty CSV column value or an exact top-level JSON record field. CSV requires one matching header. JSON requires an array of objects whose keys are strings or numbers. Each side must contain exactly one row per key, with the same set of keys. This relaxes only the outer row order. A JSON string key and a numeric key remain distinct. Other arrays stay ordered.

Specify nonnegative finite `absoluteTolerance` or `relativeTolerance` to compare numbers. The accepted error is at most `max(absoluteTolerance, relativeTolerance × abs(expected))`. Missing tolerances count as zero. A relative tolerance of 0.01 means 1%. Around zero the absolute term determines the allowance. Keys always match exactly. JSON numeric strings remain strings. For CSV, a supplied tolerance (including zero) enables numeric comparison for non-key cells only when both spellings follow JSON number syntax. For example, `2` and `2.0` can match, while `002` and `2` remain distinct.

To combine these rules with a review of the reply or a calculation across files, supply a [scoring plan](SCORING.md). The file list and explicitly declared comparators remain mandatory. A [Python evaluator](SCRIPT-EVALUATION.md) can take responsibility for a file without an explicit comparator by naming its `path`. Other files retain their own rules. Include positive and negative controls for each Python criterion.

## Generating related file checks

When given only a goal, the author can build a trial with simulated text attachments and real file delivery. Related checks normally keep the same input and output paths. If the task calls for another form of delivery, a new case can explicitly declare its inputs, required paths and reply. Independent review checks this choice against the user’s requirements. A case cannot silently change the user's explicit file comparators, keys or tolerances.

The input writer sees previous requests, input files and output names. A separate session derives the expected files from the fixed input and the user’s requirements. The evaluator can also supply an input or a complete case. Independent review checks the request, the result and the relevance of any differences before a generated case runs. Binary cases require user-supplied checks.

An exact replay has the same prompt, input paths, input bytes and local service behavior. Changing only the expected answer, operation requirements or the order of route declarations cannot create a new case. The service preserves whitespace, CSV quoting and JSON key order when checking for replays. The reviewer checks whether a task reuses development inputs. An independent file can validate the same requirements. The reviewer separately identifies any new scenarios that may guide further testing. For example, an empty JSON array can test an explicit empty-input rule even when the first example contains records. The output comparison rules above still apply.

## Repairing a case before execution

When supplying a file task directly, send the complete `prompt` and explicitly select every attachment. Public `add_probe` takes an `inputs` map. Private `run_case` takes `inputFiles` with IDs returned by `save_evaluation_file` in the current acceptance workspace. Use `{}` and `[]` respectively for no attachments. Earlier versions filled in missing material from the public trial. Omit the entire input to delegate writing a case.

In the acceptance session, `run_case` creates the draft, independently reviews it and runs the locked version once the checks pass. Set `executeWhenReady` to `false` to stop after validation. Include `outputFiles` for reference files, or leave the reference to the independent solver. User-defined comparators still apply.

The service checks access to the files and sources before saving the draft. An invalid scoring field returns `task`, `revision`, the input and reference digests, and `issue.path`. It blocks execution. Use `inspect_case` with the task ID in `case` to read the current revision without running anything. Add `revision` to inspect an older draft or `includeFields: true` to read the submitted fields. After a restart, `acceptance_state.pending` also lists the task IDs, revisions and outstanding issues.

For example, if the first criterion contains a misspelled comparison kind, send the following to `update_case`.

```json
{
  "case": "T1",
  "baseRevision": 1,
  "set": { "scoring.criteria.0.kind": "csv" },
  "requestId": "fix-csv-1"
}
```

Criterion positions start at zero. Replace a whole field with `set` or explicitly remove it with `unset`, an array of field names. For example, `"unset": ["scoring.criteria.2"]` removes the third criterion. Set `scoring.tests` to replace only the check examples, revalidate the evaluator and retain an applicable independent review.

Omitted fields retain their values. When changing the input, explicitly replace or remove dependent reference fields and the scoring plan. A stale revision returns the current revision and changed fields. Reuse an optional `requestId` only to retrieve the result of the same request. Use a new ID for a new change.

To continue a validated draft, send `case` and `baseRevision` to `update_case` without a patch. Measured answers remain sealed. Use `challenge_criterion` to review a disputed score or the acceptance plan to request another sample.

When a check is retried without editing the submitted fields, its revision number stays the same. The independent reviewer can use `inspect_case` to see the current issue and any `earlierIssues` for that revision. The private record preserves the associated failed grading checks. No action or answer is inferred from a retry.

## Reading a failed file check

The verdict covers the entire delivery. Every requested file must pass, and an extra file fails the check even when all requested files match. The failure message gives the number that matched, names missing outputs, counts unexpected files and identifies one issue per mismatched output. A missing report therefore leaves the results for the other files visible. Saved verdicts from previous runs retain their original messages.

Use the downloaded **actual output** to follow the locations. All positions start at one, including when a key allows the rows to be reordered.

- CSV counts the header as row 1. A line break inside a quoted cell belongs to the same logical row.
- JSON counts array items and object fields in the order written in the submitted file. For a nested mismatch, the line and column point to the start of the affected value. Columns count Unicode code points. CRLF counts as one line break. A missing field is reported on its containing object.
- Text positions count Unicode code points. Binary checks report a byte mismatch without printing the bytes.

The diagnostic omits key values, JSON field names, cell contents, comparison parameters and the names and contents of unrequested files.

## What execution records mean

`executions` lists recognized direct Python or Node.js invocations and calls to MCP tools advertised by Codex, Pi, OpenCode or DeepSeek Harness. Each record identifies the component and entry. A successful script status means exit code zero. A successful MCP status means the CLI confirmed the call to the advertised tool. The file checks still apply. Ambiguous shell expressions may appear only in `commands`. The records omit raw arguments, tool responses and terminal output.

A [local MCP service](SCRIPTS.md#local-mcp-services) can read only its own component within the project. Have the answering harness read the task file, pass the required values as tool arguments and write the returned data to the requested output path.

A completed file task may deliver its files without a final message when the reply is optional or forbidden. A missing required file still fails the file check. A terminated process or incomplete model response does not count as a completed submission. A completed text trial with a required reply fails that check if no text was submitted.

In Pi, OpenCode and DeepSeek Harness trials, the file tools and isolated terminal share the task workspace at `/work`. Inputs and installed components are read-only. Write deliverables at the requested paths and use `/tmp` for scratch files in the terminal. Pi's file tools can also use `/tmp`. OpenCode's file tools require project paths. The terminal cannot reach the model bridge. Temporary runtime files stay on a separate mount. A partial view of a file such as a preview of the first lines cannot establish a complete read. Codex runs its nested sandbox with the helper shipped with the selected CLI. `HG_BWRAP_BIN` selects the outer launcher.
