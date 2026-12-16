# File tasks

In Console, choose **File task** under a trial or a private check. Enter the task and add at least one expected output. Input files are optional. Give every file a distinct relative path. In **Compare**, choose a rule per output. For CSV or JSON, expand the primary key and tolerance controls if needed. Download an actual output from the comparison to inspect the original bytes.

The answering CLI receives the prompt, read-only inputs, requested output names and which paths use binary data. The files under `/work` contain actual bytes. Write intermediate results to `/tmp`. The evaluator rejects missing or extra outputs. The collector checks regular files, rejects links, and counts extra files without publishing their names or contents. Output collection uses the existing private workspace capacity, normally 64 MiB. HTTP request limits also apply to uploads, including Base64 expansion.

Keep sensitive data out of this workflow. Expected files and comparison parameters stay out of the answering CLI. The designer can use development examples. In the workflow prompts and tool results, binary data is represented by its file metadata. The answering harness still receives the actual input bytes. A model can request tools that read public inputs and return their content. Console users with access to the run can see its checks and download the files.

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

Only the declared built-in rules run. Additional executable comparators cannot be included in a request.

## Generating related file checks

Related checks keep the input and output paths, encodings, comparison rules, keys and tolerances of the first file task. A new request can change the prompt, the contents of the input files, or both. When the first task has no input files, the new prompt supplies the data. For example, a request to generate a receipt can specify a different set of items in the prompt and still request the same output file.

The input writer sees previous requests, input files and output names. A separate session derives the expected files from the fixed input and the user’s requirements. The evaluator can also supply an input or a complete case. Independent review checks the request, the result and the relevance of any differences before a generated case runs. Binary cases require user-supplied checks.

An exact replay has the same prompt, input paths and input bytes. Changing the expected answer alone cannot create a new case. The service preserves whitespace, CSV quoting and JSON key order when checking for replays. The reviewer checks whether a task reuses development inputs. An independent file can validate the same requirements. The reviewer separately identifies any new scenarios that may guide further testing. For example, an empty JSON array can test an explicit empty-input rule even when the first example contains records. The output comparison rules above still apply.

## Reading a failed file check

The verdict covers the entire delivery. Every requested file must pass, and an extra file fails the check even when all requested files match. The failure message gives the number that matched, names missing outputs, counts unexpected files and identifies one issue per mismatched output. A missing report therefore leaves the results for the other files visible. Saved verdicts from previous runs retain their original messages.

Use the downloaded **actual output** to follow the locations. All positions start at one, including when a key allows the rows to be reordered.

- CSV counts the header as row 1. A line break inside a quoted cell belongs to the same logical row.
- JSON counts array items and object fields in the order written in the submitted file. For a nested mismatch, the line and column point to the start of the affected value. Columns count Unicode code points. CRLF counts as one line break. A missing field is reported on its containing object.
- Text positions count Unicode code points. Binary checks report a byte mismatch without printing the bytes.

The diagnostic omits key values, JSON field names, cell contents, comparison parameters and the names and contents of unrequested files.

## What execution records mean

`executions` lists a recognized direct Python or Node.js invocation or an advertised native MCP tool by component and entry. A successful script status means exit code zero. For MCP it means the CLI reported successful completion. Neither status alone establishes that a file passed. Ambiguous shell expressions may appear only in `commands`. The records omit raw arguments, tool responses and terminal output.


A cleanly completed Pi file task may deliver its files without a final message. A missing required file still fails the file check. A terminated process or incomplete model response does not count as a completed submission. For a text trial the harness must still return text.

Pi's file tools and terminal share the task workspace and scratch directory. Temporary runtime files stay on a separate mount. A partial view of a file such as a preview of the first lines cannot establish a complete read. Codex runs its nested sandbox with the helper shipped with the selected CLI. `HG_BWRAP_BIN` selects the outer launcher.
