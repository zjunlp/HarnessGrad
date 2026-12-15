# Authoring project components

The planner submits a full combination with `propose_candidate`. Every component has its own `.agents/skills/<name>/SKILL.md`. Each new `author` item needs a unique lowercase name with hyphens, a short `description` for discovery, a Markdown `body` without frontmatter, and a user-facing `summary`. Select the smallest combination that covers the task.

| Kind | Use it for | What to submit |
|---|---|---|
| `skill` (default) | Steps to follow for a particular task | Body and optional Python helpers or imported Node.js helpers |
| `tool` | A Python command shared by multiple Skills | A public `entry` and source under `scripts/` |
| `instruction` | Rules that apply across the project | Body only. The host also writes it to project `AGENTS.md` |
| `reference` | Read-only tables and documents | Text files under `references/` |
| `template` | A reusable blank output layout | Text files under `assets/` |
| `mcp` | A local tool exposed through Codex's native MCP client | A Python `handler` or a stdio server under `scripts/`. Codex only |

## Project rules, reference data and templates

This proposal uses no Python. The planner names each dependency in the consuming component. For a single data file, the writer infers the entry and adds the installed path to its component's instructions. With several files, select the primary file explicitly with `entry`. Use UTF-8 text such as Markdown, CSV, JSON or YAML. Supply reusable material that can travel with the package. Exclude private case records and expected answers.

```json
{
  "reason": "Keep ticket codes and the reporting layout independently editable.",
  "author": [
    {
      "name": "ticket-policy",
      "kind": "instruction",
      "description": "Apply the team's ticket reporting rules.",
      "body": "Keep leading zeros in ticket IDs. For ticket reports read .agents/skills/priority-codes/references/codes.csv and .agents/skills/ticket-layout/assets/report.md. Map the supplied priority to its code and use the layout. Flag unknown priorities for review.",
      "summary": "Preserve IDs and apply the shared code table and layout.",
      "requires": [{ "name": "priority-codes" }, { "name": "ticket-layout" }]
    },
    {
      "name": "priority-codes",
      "kind": "reference",
      "description": "Look up a ticket priority code.",
      "body": "Match the priority in the first column and use the corresponding code.",
      "summary": "Provide a reusable priority table.",
      "files": { "references/codes.csv": "priority,code\nhigh,H\nlow,L\n" }
    },
    {
      "name": "ticket-layout",
      "kind": "template",
      "description": "Format a ticket report.",
      "body": "Fill one copy per ticket. Leave the original template untouched.",
      "summary": "Standardize the ticket report.",
      "files": { "assets/report.md": "## Ticket {{id}}\n\nPriority {{code}}\n" }
    }
  ]
}
```

The host appends project instruction bodies in proposal order and manages their delimiters. Omit `entry` and `files` on an instruction. All three kinds are read-only and cannot contain scripts. Write completed reports to the requested output separately.

## Shared Python command

```json
{
  "reason": "Use the same calculation to prepare and verify batch reports.",
  "author": [
    {
      "name": "batch-report",
      "description": "Report the total of a batch of integer counts.",
      "body": "Run python3 .agents/skills/batch-add/scripts/add.py followed by one argument per count. On success return the total. On failure ask for corrected counts.",
      "summary": "Use the shared total for a batch report.",
      "requires": [{ "name": "batch-add" }]
    },
    {
      "name": "batch-review",
      "description": "Verify a reported batch total.",
      "body": "When available, run python3 .agents/skills/batch-add/scripts/add.py on the individual counts. Otherwise add the counts manually. Report the difference from the stated total.",
      "summary": "Compare a reported total against the underlying counts.",
      "requires": [{ "name": "batch-add", "optional": true }]
    },
    {
      "name": "batch-add",
      "kind": "tool",
      "entry": "scripts/add.py",
      "runtime": { "python": "3" },
      "description": "Sum a batch of signed decimal integers.",
      "body": "From the project root, run python3 .agents/skills/batch-add/scripts/add.py followed by one argument per integer. If no values are supplied, ask for the batch. On success return the printed total. On a nonzero exit, report invalid input and do not guess a total.",
      "summary": "Compute an integer total for a batch of any size that fits the command line.",
      "files": {
        "scripts/add.py": "import sys\nif not sys.argv[1:]:\n    sys.exit('missing values')\ntry:\n    print(sum(map(int, sys.argv[1:])))\nexcept ValueError:\n    sys.exit('invalid integer')\n"
      }
    }
  ]
}
```

When using `author`, submit Python files at Skill-relative `scripts/*.py` paths. Nested directories are allowed. Explain how to provide input, interpret output and handle errors. Prefer a direct `python3 .agents/skills/<name>/scripts/<file>.py` command and use a scratch input file for large data. The writer adds a missing install path when the entry is clear. It never invents CLI arguments. For a shared tool with several scripts, declare the public `entry` explicitly.

Imported Skills can also include Python sources under `lib/`, `src/` and `helpers/`, plus dependency declarations such as `scripts/requirements.txt`. These files remain read-only in `author`. Keep their original layout and use the invocation documented by the Skill. The host does not add these directories to `PYTHONPATH`. During trials, declared third-party packages must already be available in the [approved package directory](LIBRARY.md). Independent `probe_script` checks have only the standard library and the selected component files.

Imported Skills can carry self-contained `.mjs` and `.cjs` helpers under `scripts/`, `lib/`, `src/` or `helpers/`. Codex and Pi can invoke them with Node.js in the isolated trial. Use supported built-ins or explicit relative imports of included scripts. The importer checks syntax and dependency declarations without running the code or installing npm packages. These files remain read-only in derived components. Independent `probe_script` checks support Python only.

Write for fresh inputs with the standard library. Keep credentials, host paths, network calls, subprocesses, example records and answers out of source.

## Local MCP service for Codex

For a deterministic operation with a single text input, provide a complete Python function named `handle`. The [server generator](../../customization/src/designer-mcp.ts) supplies protocol handling and declares a `run` tool whose argument is `input`, a string. Return a string or a JSON-compatible value. The wrapper formats the result as text and reports handler failures without returning a traceback.

```json
{
  "reason": "Expose repeatable text normalization as a native Codex tool.",
  "author": [
    {
      "name": "normalize-label",
      "kind": "mcp",
      "description": "Normalize whitespace and capitalization in a label.",
      "body": "Pass the original label as the input field and return the normalized text.",
      "summary": "Normalize labels with one local operation.",
      "handler": "def handle(text):\n    return ' '.join(text.split()).upper()\n"
    }
  ]
}
```

The default file is `scripts/server.py`. The host generates the launch configuration. The service ID is `hg_` followed by the component name with hyphens replaced by underscores. Here, calling `run` on `hg_normalize_label` with `{"input":"  north   sea "}` returns `NORTH SEA`.

For custom tool schemas, omit `handler` and provide a complete Python stdio MCP server in `files`. Select one `entry` when including helper modules. Use standard-library Python, read newline-delimited JSON-RPC requests and reserve stdout for flushed protocol replies. Support initialization, tool discovery and tool calls. Keep the operation self-contained. The isolated service receives data through its tool arguments and can read its own component directory. Do not rely on other project files, network access or external commands. Pi projects can use a `tool` component instead.

## Assembly and removal

The [assembler](../../customization/src/components.ts) resolves required components from the proposal, the preceding candidate and then the available catalog. If multiple catalog entries match, select the intended version explicitly with `catalogIds`. Assembly keeps the proposal order and includes each shared tool once. Missing required components, cycles, conflicting pins and conflicting runtime requirements block a trial. Literal cross-component script calls must use the target tool's declared `entry` and appear in a consumer with a matching `requires` declaration. Dynamic calls are outside this check.

Omit `sha256` in a new dependency to pin the resolved component automatically. The digest covers its installed content, entry point, runtime and dependency pins. A retained consumer keeps its original pins. To accept a changed tool, submit a revised consumer with its complete `requires` list and omit the old pin for that tool. A pin on an optional dependency survives its removal.

Optional dependencies are included only when selected or required elsewhere. A consumer must describe its fallback. In the example, removing `batch-add` while `batch-report` remains fails because that consumer requires the tool. After removing `batch-report`, the reviewer can run with or without the tool. Removal normally keeps all other components. With `pruneUnusedTools` enabled, removal also discards tools that lose their last user in that operation. Originally independent tools stay installed.

Use `runtime.harness` to declare an actual dependency on `codex` or `pi`. The `python` setting accepts major, exact minor or minimum minor versions such as `3`, `3.10` and `>=3.9`. New scripts use system Python and its standard library. Imported components can declare third-party `packages` and Python version ranges. An operator can provide a [dedicated package directory](LIBRARY.md) with `HG_CUSTOMIZATION_SKILL_PACKAGES`. Runtime checks read distribution metadata without importing the packages. Codex and Pi mount the whole directory read-only for combinations with matching declarations. Review all packages in this shared directory, including transitive dependencies. The service does not run an installer. MCP servers remain limited to the standard library.

## Revision and checks

- Use `retain` to keep a component unchanged. To revise one, submit its name and complete replacement text in `author`. A supplied `files` map replaces that kind's editable files. For `skill` and `tool`, include all scripts to keep. For `reference`, `template` and `mcp`, omitting the payload on a same-kind text revision reuses the prior files. To regenerate a service, submit a new `handler`. Existing same-kind `requires` and `runtime` persist unless replaced. Use `[]` and `{}` respectively to clear editable requirements. Derivatives preserve imported package requirements and detected dependencies. An MCP service always requires Codex.
- Select compatible packages by versioned `catalogIds`. To create a derivative, set `author[].deriveFrom` to a catalog ID or a previous component name with recorded provenance. Choose a new name and describe the change in `summary`. The writer preserves source license notices and reuses applicable attachments until replaced. Further edits by name preserve `derivedFrom` and append the predecessor's name and content digest to `history`. The ZIP omits private revision summaries. Review upstream permissions before modifying or distributing files.
- The [proposal parser](../../customization/src/designer.ts) and [delivery checks](../../customization/src/delivery.ts) reject invalid paths, collisions, malformed text and attempts to overwrite catalog Skills. The parser checks sensitive content separately from literal copies of public examples.
- You can use a shared label or a fallback message inside a rule, a template or a conditional branch. The parser checks for whole example inputs or answers in fields, replacement text, standalone rows and multiline blocks. For file tasks it checks the payloads. It also checks Python scripts and MCP handlers that only output a single literal. Review code and rules for case-specific logic and try fresh inputs to test generalization.
- The [compiler check](../../customization/src/designer-scripts.ts) passes custom Python sources as data to a fixed checker in the [analysis sandbox](../../customization/src/analysis-tool.ts). It compiles without executing programs or importing their dependencies. A syntax error identifies the file and line. If isolation fails, the script proposal fails. The checker uses the actor's system Python and the analysis resource limits in [local setup](README.md#run-locally). Analysis-only interpreter and package overrides do not change the actor environment.

## Reading the evidence

For an instruction, look for the native project context being loaded. For a reference or template, look for a complete read of its declared entry. For an MCP service, look for a successful native tool call. Discovery alone leaves actual use unconfirmed.

A successful compile establishes syntax only. During a trial the answering agent can run the installed script inside its isolated workspace. A recorded command such as `python3 batch-add/scripts/add.py` with exit code zero establishes that invocation completed successfully. Generic command labels, a Skill read or an answer alone leave script use unconfirmed. Check the result against the expected output and test new inputs independently.

The selected candidate ZIP includes `skills/<name>/SKILL.md`, the script files and the component file list in `manifest.json`. Delivery verifies the archived bytes and checks Skill discovery in a clean project. **The public task replay after reinstallation can execute the delivered scripts** in the isolated answering environment. Review every file before installing or executing generated code elsewhere. The customization sandbox does not travel with the ZIP.

To exercise the offline fixtures from a temporary directory outside the checkout, set `repo` to the checkout path and run `node --test "$repo"/customization/test/{designer*,components*}.test.ts` in Bash with Node.js 26. Set `HG_CODEX_BIN` and `HG_CUSTOMIZATION_PI_BIN` for the native tests. The fixtures serve synthetic model responses on loopback.
