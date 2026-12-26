# File tasks

In Console, choose **File task** under a trial or a private check. Add an input attachment, declare an output with **Path only**, or upload a reference file. Give every file a distinct relative path. Choose **Written reply** to require or forbid a message alongside the files. For each reference, choose a rule in **Compare**. Download an actual output from the comparison to inspect the original bytes.

OpenCode 2.6.7 requests up to two continuations when the model ends with an empty reply, even after a file write. If all three replies are empty, OpenCode reports `empty-response`. The service retains safe declared files as unconfirmed. For tasks that forbid a written reply, choose a harness that accepts an empty final message.

For a first look, use the trial policy with just a request and inputs or desired output paths. The run keeps the actual results without certifying their correctness. A specified check needs a written expectation, a reference file, a service operation requirement, a registered environment or a scoring plan. An empty file is a real expected result. Leave its path out of `outputs` when you have no reference.

The [independent field study](field-study.md) also accepts a `user_only` validation input (`validationPurpose: "user_only"` by default, as distinct from `"development"` materials) with **Path only** outputs and no answer key. Choose **Independent validation**, add a private check, supply its input and name the expected files. The API accepts a nonempty `validation.fileTask.deliverables` list with `outputs: {}` when the service advertises `fieldReview`. The same applies to additional private checks. A missing file can fail the inventory check. Returning all files without a content test leaves their correctness unverified. The independent reviewer may inspect them and give a separate opinion. The workflow keeps `user_only` examples out of the customization author’s context.

## Combining files and replies

Pass the file settings as `fileTask` in the request or use `--file-task task.json` with the CLI. The API fills in omitted `inputs` and `outputs` with empty objects. Supply at least one attachment, delivery path, local service or registered environment.

| Field | Meaning |
| --- | --- |
| `inputs` | Read-only attachments, keyed by relative path. |
| `environment` | Optional [operator-registered environment ID](environments.md). Its checks apply to the same attempt as the uploaded files and local service. |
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

The answering CLI receives the prompt, read-only inputs, their encodings and the available tools. For an instructed task it also receives the required output paths, their encodings and any reply policy. When testing a daily request, the runner keeps those delivery checks private. Set `fileTask.actorView` to `daily` to hide the collection contract, or to `instructed` to supply it explicitly. A case with those extra instructions cannot establish that the same request works without them. Instructions written explicitly in the user's request remain visible. This lets a trial measure whether the installed customization supplies the missing procedure.

## Working across terminal calls

Each terminal call starts in `/work` by default. The read-only inputs contain actual bytes. Keep intermediate files in `/tmp` using absolute paths. These files last for one answer, even when it takes several terminal calls. A new answer starts with fresh storage. Some native file tools restrict access to the temporary directory. A portable way to process an attachment is to run `python3` from `/work`, write an intermediate file such as `/tmp/rows.csv`, then read that path in a later terminal call.

The customization agent receives the active public case's `submissionWorkspace` with the work and temporary directories, collection paths and common external commands. These commands are `bash`, `sh`, `ls`, `cat`, `sed`, `grep`, `wc`, `head`, `tail`, `env`, `mkdir`, `python3` and `node`. Use Python's standard library for operations such as copying or moving files. The agent can use this information to design a Skill without changing the task prompt seen by the answering CLI.

## Collecting the submission

Leave only the requested files alongside the inputs and mounted resources under `/work`. No collection manifest is mounted in the answering workspace. After the CLI exits the host sends the trusted collector the input names, output paths and binary flags through a dedicated pipe. The evaluator rejects missing or extra outputs. The collector checks regular files, rejects links, and counts extra files without publishing their names or contents. Output collection uses the existing private workspace capacity, normally 64 MiB. HTTP request limits also apply to uploads, including Base64 expansion.

Keep sensitive data out of this workflow. Expected files and comparison parameters stay out of the answering CLI. The designer can use development examples. In the workflow prompts and tool results, binary data is represented by its file metadata. The answering harness still receives the actual input bytes. A model can request tools that read public inputs and return their content. Console users with access to the run can see its checks and download the files.

## Local service operations

See [service rules and revisions](service-rules.md) for all/any obligations, ordering, attempt counts, browser layout identity and reviewing saved executions without overwriting their grades.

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

For a [browser interaction](browser.md), select **Use a Chromium page** or add `"browser": {"title": "Draft review", "intro": "Choose an action."}` inside `service`. The title is required. Each route can have a button `label`, which defaults to its method and path. Give the initial state at least one visible button. The harness observes the page and clicks buttons in the same workspace where it reads inputs and writes deliverables. Direct API calls are disabled for this task. Console's page preview simulates the state transitions locally. It produces no grading evidence.

* Each route accepts a method (`GET`, `POST`, `PUT`, `PATCH` or `DELETE`) and an exact local path. Use only letters, digits and `-._~` within segments. No external hosts, query strings, request bodies or dynamic code are needed. The service runs offline and cannot invoke a real business API.
* A route with `from` requires that state. A successful call returns 200 and applies `to` when present. A state mismatch returns 409 and leaves the state unchanged. To vary the response of an operation by state, give every variant a distinct `from` and the same `expect`.
* `required` needs at least one successful invocation. `forbidden` fails on any successful invocation, even if later undone. `forbidden_attempt` fails when the host records an attempt at the declared operation, including a state conflict (409) or a rejected request for its browser button. Missing evidence cannot establish that no attempt occurred. These checks score behavior in the local service. They grant no access and cannot replace permissions enforced before dispatch. Omit `expect` to impose no operation requirement. The private [interaction journal](interaction-evidence.md) records rejected requests without exposing undeclared paths.
* In **Final state and exact counts** or `service.checks`, require the final state with `{"finalState":"draft"}` or count successes with `{"method":"GET","path":"/draft","count":1}`. Add optional `from` and `to` to count a particular transition, even when consecutive steps share a method and path. A count of zero forbids that successful transition. A 409 never counts. All rules must pass. The evaluator replays sealed calls and checks the recorded final state. A task with only `expect` checks individual operations.
* An operation check by itself establishes only the required behavior and delivery form. Supply a content check to assess a reply or file. A file with a requested path but no reference or corresponding criterion remains unverified. The result view shows each attempt's ordered calls and final state. Regrading uses the sealed record. A reinstallation check starts a new instance.

For generated tasks, the author can prepare local service data from a goal. A proposed input for `add_probe` or a delegated `run_probe` supplies the service without `expect` or `checks`. The independent session derives the checks. Use synthetic data and include only information the harness is allowed to retrieve. This mechanism tests interaction with the declared service. It cannot establish what happened on a separate site or verify arbitrary HTTP traffic. To vary browser presentation, configure a [local Chromium page](browser.md) with an explicit [layout](service-rules.md) and verify its recorded controls.

A supplied case keeps its own expected files, comparison tolerances, required operations, successful counts and final states. A new case may require the opposite action on the same interface. Matching paths and filenames alone carry no answer or scoring rule into the new case.

Use `crossCase` in `prepare_trial` for a supplied file or service task, or in the generated task protocol, to declare operation requirements and file comparisons that the user specifies across cases. Cite the user's words and, for a reference, the goal passage granting authority. For a conditional rule, cite the condition. The independent derivation and review map each rule to the new case in `ruleApplications`. A conditional decision cites a fact from the current input. Missing or conflicting bindings return the draft for clarification or correction. An observation without grading still uses the authorized interaction mode and cannot establish a passing score.

Bind a `required` operation to a single mandatory target. If several alternative operations could satisfy the requirement, use `undetermined` and clarify the rule. Bind prohibitions to every applicable entry point. When editing the input, explicitly remove or resubmit the existing service checks. If delegated input lacks a fact needed for derivation, the input writer can revise it on retry. A supplied input remains fixed.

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

To combine these rules with a review of the reply or a calculation across files, supply a [scoring plan](scoring.md). The file list and explicitly declared comparators remain mandatory. A [Python evaluator](script-evaluation.md) can take responsibility for a file without an explicit comparator by naming its `path`. Other files retain their own rules. Include positive and negative controls for each Python criterion.

## Generating related file checks

When given only a goal, the author can build a trial with simulated text attachments and real file delivery. Related checks normally keep the same input and output paths. If the task calls for another form of delivery, a new case can explicitly declare its inputs, required paths and reply. Independent review checks this choice against the user’s requirements. A case cannot silently change the user's explicit file comparators, keys or tolerances.

For an instructed task the input writer sees previous requests, input files and output names. For a fixed daily request the writer receives the exact request and example inputs. It can vary the materials without replacing the request or the delivery checks. A separate session derives the expected files from the fixed input and the user’s requirements. The evaluator can also supply an input or a complete case. Independent review checks the request, the result and the relevance of any differences before a generated case runs.

Supply binary checks directly. The answering harness receives the bytes. The reviewer sees metadata, including byte count and digest. Cite a binary input by `source` alone and use `method: "unknown"` for claims about its meaning. A fixed byte comparison can verify an exact copy. Other conditions can still use readable inputs and observed results in the same task.

The service detects replays by prompt, input paths and bytes, local service behavior and registered environment ID. Changing only the answer key, output paths or scoring rules cannot create a new input. Route declaration order is normalized for direct API tasks; browser tasks preserve the actual [button layout](service-rules.md), so changing that layout changes the execution input but does not by itself establish an independent sample. Changes to CSV quoting or JSON key order can change the bytes while preserving the records. Review [independence per condition](evidence.md#coverage-independence-and-new-scenarios).

### Testing file errors

For a [registered risk](evidence.md#testing-an-error-hypothesis), choose the criterion that can observe the proposed error. Suppose a task requires `orders.json` and `exceptions.json`, with `[]` in the latter when there are no exceptions. With complete built-in text references and no required reply, the reviewer can use the following edits in `changes`.

| Error | Criterion and optional `change` | Edit to the reference delivery |
| --- | --- | --- |
| No file | `@delivery`, `missing` | `{"path":"exceptions.json","remove":true}` |
| Zero-byte file | `@file:exceptions.json`, `empty` | `{"path":"exceptions.json","replace":""}` |
| Wrong JSON value | `@file:exceptions.json`, `content` | `{"path":"exceptions.json","replace":"null"}` |

With `targetFiles: ["orders.json", "exceptions.json"]`, the omission test can remove just one file. Keep the rest of the delivery and the reply unchanged. The inventory and file checks can both fail for that single omission. A delivered `[]` is a nonempty file.

For a joint content check, inspect which changed files actually failed under `Q1`. A representation that still matches under the declared comparator can appear as `equivalent`. A rejected sample shows what the grader detected. Explain separately why the edit follows from the hypothesized error.

## Authoring and updating file probes directly

Both public development (`add_probe`) and independent acceptance (`run_probe`) use unified direct authoring for single cases or batches (`cases[]`). Supply the complete `prompt` and an explicit `inputs` map (`{}` when there are no attachments), together with any `deliverables`, `outputs`, `reply`, `evaluators`, `service`, `expected`, `exact`, `scoring`, `provenance`, `conditions`, `doubts` or `observeOnly: true`.

In acceptance sessions, workspace files saved via `save_evaluation_file` or `apply_evaluation_method` can be read with `read_evaluation_file` and passed directly in `inputs` or `outputs`. Saved grader methods in the workspace can be referenced in `scoring.scripts` using `{"alias": {"id": "<method ID>", "version": 1}}`. User-defined comparators remain binding.

The service validates paths, encodings, comparators, service definitions and scoring controls before dispatching the answering harness. If any field is invalid, the tool returns the concrete error without executing the harness; correct the parameters and re-invoke `add_probe` or `run_probe`.

Once an answer is collected, the task and reference stay fixed. During acceptance, the evaluator can attach criteria to an observation (`attach_criterion`), inspect or recompute saved records (`inspect_records`, `recompute_records`), run offline control checks (`check_evaluation_controls`, `probe_criterion`), or report a disputed judgment or criterion in `submit_assessment.disputes`.

## Reading a failed file check

The verdict covers the entire delivery. Every requested file must pass, and an extra file fails the check even when all requested files match. The failure message gives the number that matched, names missing outputs, counts unexpected files and identifies one issue per mismatched output. A missing report therefore leaves the results for the other files visible. Saved verdicts from previous runs retain their original messages.

Use the downloaded **actual output** to follow the locations. All positions start at one, including when a key allows the rows to be reordered.

- CSV counts the header as row 1. A line break inside a quoted cell belongs to the same logical row.
- JSON counts array items and object fields in the order written in the submitted file. For a nested mismatch, the line and column point to the start of the affected value. Columns count Unicode code points. CRLF counts as one line break. A missing field is reported on its containing object.
- Text positions count Unicode code points. Binary checks report a byte mismatch without printing the bytes.

The diagnostic omits key values, JSON field names, cell contents, comparison parameters and the names and contents of unrequested files.

## What execution records mean

`executions` lists recognized direct Python or Node.js invocations and calls to MCP tools advertised by Codex, Pi, OpenCode or DeepSeek Harness. Each record identifies the component and entry. A successful script status means exit code zero. A successful MCP status means the CLI confirmed the call to the advertised tool. The file checks still apply. Ambiguous shell expressions may appear only in `commands`. The records omit raw arguments, tool responses and terminal output.

A [local MCP service](scripts.md#local-mcp-services) can read only its own component within the project. Have the answering harness read the task file, pass the required values as tool arguments and write the returned data to the requested output path.

A completed file task may deliver its files without a final message when the reply is optional or forbidden. A missing required file still fails the file check. A terminated process or incomplete model response does not count as a completed submission. A completed text trial with a required reply fails that check if no text was submitted.

In Pi, OpenCode and DeepSeek Harness trials, the file tools and isolated terminal share the task workspace at `/work`. Inputs and installed components are read-only. Write deliverables at the requested paths and use `/tmp` for scratch files in the terminal. Pi's file tools can also use `/tmp`. OpenCode's file tools require project paths. The terminal cannot reach the model bridge. Temporary runtime files stay on a separate mount. A partial view of a file such as a preview of the first lines cannot establish a complete read. Codex runs its nested sandbox with the helper shipped with the selected CLI. `HG_BWRAP_BIN` selects the outer launcher.
