# Authoring project components

The planner submits a full combination with `propose_candidate`. Every component has its own `.agents/skills/<name>/SKILL.md`. Each new `author` item needs a unique lowercase name with hyphens, a short `description` for discovery, a Markdown `body` without frontmatter, and a user-facing `summary`. Select the smallest combination that covers the task.

| Kind | Use it for | What to submit |
|---|---|---|
| `skill` (default) | Steps to follow for a particular task | Body and optional Python helpers or imported Node.js helpers |
| `tool` | A Python command shared by multiple Skills | A public `entry` and source under `scripts/` |
| `instruction` | Rules that apply across the project | Body only. The host also writes it to project `AGENTS.md` |
| `reference` | Read-only tables and documents | Text files under `references/` |
| `template` | A reusable blank output layout | Text files under `assets/` |
| `mcp` | A local tool exposed through the native MCP client in Codex, Pi, OpenCode or DeepSeek Harness | A Python `handler` or a Python stdio server under `scripts/` |

## Project rules, reference data and templates

This proposal uses no Python. The planner names each dependency in the consuming component. For a single data file, the writer infers the entry and adds the installed path to its component's instructions. With several files, select the primary file explicitly with `entry`. Use UTF-8 text such as Markdown, CSV, JSON or YAML. Supply reusable material that can travel with the package. Exclude sensitive case records and expected answers.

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

Skills can also include Python sources under `lib/`, `src/` and `helpers/`, plus dependency declarations such as `scripts/requirements.txt`. These files can be edited with `author`. Keep their original layout and use the invocation documented by the Skill. The host does not add these directories to `PYTHONPATH`. The host prepares declared packages before a trial. Script probes receive the selected component’s dependencies from the same lock.

Skills can carry self-contained `.mjs` and `.cjs` helpers under `scripts/`, `lib/`, `src/` or `helpers/`. Codex, Pi, OpenCode and DeepSeek Harness can invoke them with Node.js in the isolated trial. Use supported built-ins or explicit relative imports of included scripts. The importer checks syntax and dependency declarations without running the code or installing npm packages. Use `files` or `changes` to adapt a Node.js script in a Skill. The host checks its final module references, including files copied from other sources. Use `probe_script` for isolated Python and Node.js checks during development or independent review.

Write for fresh inputs. Use the standard library or declare the packages you need. Keep credentials, host paths, network calls, subprocesses, example records and answers out of source.

## Local MCP services

Omit `runtime.harness` to share one component across Codex, Pi, OpenCode and DeepSeek Harness. If a service depends on one CLI, set that field explicitly. A consuming Skill should declare the component in `requires` and describe which tool to call through the CLI. Keep the tool name short and use letters, digits and underscores for consistent spelling.

For a deterministic operation with a single text input, provide a complete Python function named `handle`. The [server generator](../../customization/src/designer-mcp.ts) supplies protocol handling and declares a `run` tool whose argument is `input`, a string. Return a string or a JSON-compatible value. The wrapper formats the result as text and reports handler failures without returning a traceback.

```json
{
  "reason": "Expose repeatable text normalization as a local MCP tool.",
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

The default file is `scripts/server.py`. Calling `run` with `{"input":"  north   sea "}` should return `NORTH SEA`. HarnessGrad generates the launch configuration for the selected CLI. Each CLI advertises the tool in its own format.

| Answering CLI | Service ID for `normalize-label` | Tool advertised to the model |
| --- | --- | --- |
| Codex 0.180.0 | `hg_normalize_label` | `run` in the `mcp__hg_normalize_label` namespace |
| Pi 1.12.0 | `hg_normalize_label` | `mcp__hg_normalize_label__run` |
| OpenCode 2.6.7 | `hg_normalize-label` | `hg_normalize-label_run` |
| DeepSeek Harness 0.3.0-rc.5 | `hg_normalize_label` | `mcp__hg_normalize_label__run` |

Use the [generated IDs](../../customization/src/mcp-id.ts) and the CLI's tool list when checking other names. OpenCode keeps hyphens in service IDs. Pi can shorten long names. DeepSeek Harness uses a hashed service ID if the original ID exceeds 32 characters. Do not hard-code one CLI's spelling into a shared caller.

For custom tool schemas, omit `handler` and provide a complete Python stdio MCP server in `files`. Select one `entry` under `scripts/` when including helper modules. Read newline-delimited JSON-RPC requests and reserve stdout for flushed protocol replies. Handle `initialize`, `tools/list` and `tools/call`. Each selected service must expose at least one tool. See the [UTC server](../../customization/examples/catalog/utc-normalizer/scripts/server.py) for an example.

Use the Python standard library and pass task data through tool arguments. [Bubblewrap](deployment.md#configure-the-host) runs the server with `--disable-userns` and mounts only its own component read-only within the project. It cannot read the task workspace, connect to the network or launch external programs. Remote endpoints, upstream launch commands and custom environment settings are unsupported.

## Assembly and removal

The [assembler](../../customization/src/components.ts) resolves required components from the proposal, the preceding candidate and then the available catalog. If multiple catalog entries match, select the intended version explicitly with `catalogIds`. Assembly keeps the proposal order and includes each shared tool once. Missing required components, cycles, conflicting pins and conflicting runtime requirements block a trial. Literal cross-component script calls must use the target tool's declared `entry` and appear in a consumer with a matching `requires` declaration. Dynamic calls are outside this check.

Omit `sha256` in a new dependency to pin the resolved component automatically. The digest covers its installed content, entry point, runtime and dependency pins. A retained consumer keeps its original pins. To accept a changed tool, submit a revised consumer with its complete `requires` list and omit the old pin for that tool. A pin on an optional dependency survives its removal.

Optional dependencies are included only when selected or required elsewhere. A consumer must describe its fallback. In the example, removing `batch-add` while `batch-report` remains fails because that consumer requires the tool. After removing `batch-report`, the reviewer can run with or without the tool. Removal normally keeps all other components. With `pruneUnusedTools` enabled, removal also discards tools that lose their last user in that operation. Originally independent tools stay installed.

Set `runtime.harness` to `codex`, `pi`, `opencode` or `deepseek-harness` only when the component depends on that harness. The `python` setting accepts major, exact minor or minimum minor versions such as `3`, `3.10` and `>=3.9`. The host uses the fixed system Python. Python Skills and tools may declare third-party dependencies. Local MCP servers use the standard library only.

### Dependency scope and probes

Declare the direct dependencies in `runtime.packages`, for example `{"runtime":{"packages":["sample-data>=2,<3"]}}`. The host also reads the component's root `requirements.txt`, falling back to `scripts/requirements.txt` if the root file is absent, and PEP 723 declarations in installed Python sources. Other lists are available for review. To use one of them, copy it to `requirements.txt`, edit the shared list, or declare its needed packages in `runtime.packages`. Removing a script removes only its own declarations. Each component gets its own packages. The [research environment](research.md#preparing-a-scientific-python-environment), baseline harness and evaluator stay separate.

The host uses `uv` on its trusted PATH to resolve and prepare compatible wheels, including transitive dependencies. It skips source builds and upstream installation commands. Scripts run offline. Import and catalog previews describe requirements without installing packages or running the component.

| Host configuration | Source for a new resolution |
| --- | --- |
| Default | Local resources only. The host can reuse a verified cached environment. |
| `HG_CUSTOMIZATION_ONLINE_PACKAGES=1` | The host may query PyPI at `pypi.org` and fetch wheels from `files.pythonhosted.org` when authorized. |
| `HG_CUSTOMIZATION_WHEELHOUSE` | Absolute path to a trusted local wheel directory. Supply the whole dependency tree. This selects offline resolution even if PyPI is enabled. |

**Permission to send package names.** The host checks outbound permission before contacting the index or downloading wheels. A public component pinned by the host can use its original declarations. For a deployment-managed catalog, set `"allowPackageLookup": true` on a specific entry in `HG_CUSTOMIZATION_CATALOG_DIR/index.json` to authorize its original declarations. A local import or an uploaded ZIP carries no automatic lookup permission. Editing the requirements does not transfer the original permission to the new list. A local cache hit or offline resolution needs no network approval.

When the service and run permit downloads but the declarations lack permission, the main agent can use `ask_user` with `packageLookup`. Set `purpose` to `plugin` or `analysis` and include the full `packages` list. The service supplies the destination sites. The user can [approve the request](cli.md#运行中提问或补充要求) for that purpose, list and sites in this run, including the indirect queries needed for resolution. On refusal, use local resources or change the approach. The answer script itself gets no network access.

**Checking a candidate.** Pass `test: false` to `propose_candidate`. For third-party Python dependencies the host prepares a clean temporary project and checks the installed files and launcher without running plugin code or calling the answering model. Read `prerequisites` in the result or use `list_candidates` with the saved candidate number. A preparation failure returns a draft with `preparationError`. Keep the components you want in `retain` to retry. For example, to recheck a draft containing only `table-export` after the missing wheels become available, submit the following request.

```json
{
  "retain": ["table-export"],
  "test": false,
  "reason": "Check whether the exporter and its dependencies can be installed."
}
```

An unprepared draft cannot run a trial or a probe. To request a fresh resolution, set `refreshDependencies: true` on the proposal. A changed lock requires a separate trial.

**Installation and execution.** The lightweight archive carries a lock with the tested interpreter, platform, script entries, versions, sources and content digests. [Installation](delivery.md#在目标项目检查或安装) checks the Python major and minor version, declared constraints, platform and digests of the prepared package directory and distribution metadata. The host keeps `wheel-cache/` under its private customization data directory. The offline backup excludes this cache. Keep the matching wheels for offline restoration.

Trials and installed projects use the same launcher to select dependencies. Start the installed harness with the launcher in the receipt. From the project root, call `python3 .agents/skills/<name>/scripts/<file>.py`. An absolute interpreter path such as `/usr/bin/python3` bypasses the PATH selector. Standalone Python snippets get no component search path. The launcher skips `.pth` processing and does not add wheel command-line entry points to PATH. The shared terminal can read other approved components' staged files. Keep mutually untrusted components in separate environments. Run the script or a harness trial to check imports and behavior.

After saving a public candidate with `test: false`, the planner can run `probe_script` before a full trial. For the example above, the request below prints the sum. Candidate 0 denotes the original.

```json
{"candidate":1,"component":"batch-add","path":"scripts/add.py","argv":["2","5"]}
```

For a public development case with text or binary files, pass `example: 1` for the first case, or its one-based number. The tool supplies the public inputs, requested output paths and declared encodings. Omit `inputs` and `outputs` in that mode. Pass any filenames required by the script in `argv`. The probe does not receive reference files or graders. This probe only stages the files. Run a full trial for interactions with a live task environment.

An invalid component or entry returns `availableEntries` with valid component and path pairs for this candidate. Text outputs appear in `artifacts`. Each declared binary output in `binaryArtifacts` exposes only its byte count and SHA-256 digest. A script can print a short diagnostic when a format-specific check is needed.

For a custom probe, use `stdin` for text, `inputs` for a map of read-only UTF-8 files, and `outputs` for the paths to collect. Inputs and outputs are relative to a new `/work`. A tool must use its declared entry. The probe stages the chosen component and its declared component dependencies with the same files and executable modes as a trial. It runs Python scripts through the project launcher and its checked `python3` selector. It runs `.mjs` and `.cjs` entries with the pinned Node.js executable. For either runtime, `argv` contains only the script arguments. The probe ignores research-only interpreter and package settings. It applies the analysis memory, output and timeout limits and blocks network access and child processes. Calls to a different interpreter, a direct shebang or a command requiring additional tools still need a separate trial. Only public test data belongs in these arguments. No saved case, reference or evaluator is implicitly passed.

Inspect the exit code, untrusted stdout and stderr, file contents, and component and dependency hashes independently. A resource lookup can fail despite a successful compile. A process can exit zero while omitting an output. A missing exit code can indicate an unavailable sandbox or an interrupted probe. This stricter process check provides diagnostic evidence only. The complete harness still needs a trial through its ordinary CLI and the installed package still needs verification on its target.

### Trying different inputs and time limits

Choose variations that should preserve a result or a constraint, then vary the input size. For example, with the `batch-add` script above, both orders should produce 7 and repeating the pair 100 times should produce 700. Use `work_write` to save this Python as `plans.py` in the [experiment workspace](planner.md#work-on-an-experiment) and submit `{"command":"python3 plans.py"}` to `run_experiment`.

```python
from hg_experiment import Plan

plan = Plan()
entry = dict(candidate=1, component="batch-add", path="scripts/add.py")
for name, counts in [("first", [2, 5]), ("swapped", [5, 2]), ("larger", [2, 5] * 100)]:
    args = dict(entry, argv=list(map(str, counts)), timeout=2.5)
    plan.add("probe_script", args, save_as=name + ".json")
plan.emit()
```

After the batch, use `work_shell` to check each saved result independently. For a task with multiple valid answers, check the required properties of the returned files. For paged results, read the JSON via `read_tool_result` with the saved `resultRef`. The summary preserves `timing` and any `exitCode`. A failed probe stops the batch and leaves later steps unissued.

The optional `timeout` is a positive number of seconds for this probe only, rounded up to a millisecond within Node's timer range. The operator can set `HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`. The shorter limit applies. With both omitted there is no additional timer. Enclosing cancellation still interrupts the call. This setting never changes a trial, delivery binding or installation check.

The reply records `command` with the working directory, launcher when used, program, entry and arguments, along with `dependencies` and the component digest. Inspect `stdout` and `stderr` even on success. The script's exit code, a termination signal and a failure to start the sandbox are separate observations. Read a long reply by its `resultRef` with `read_tool_result`. The reviewer can inspect a private item with `actions.read`. A withheld or invalid stream has an explanation in `unavailable`. The file collector sends requested results separately from the script's output. Each of the two channels has the configured analysis output limit. An oversized file report is discarded as a whole.

Once the host attempts to launch the sandbox, the reply includes `timing` even on failure. A request rejected before launch has no measured time.

* `requestedMs`, `operatorMs` and `limitMs` give the requested, configured and effective probe limits. A missing limit is `null`.
* `durationMs` measures elapsed wall time from arming the timer through process and pipe closure. It includes startup and file collection, excludes dependency staging and can exceed the limit during cleanup.
* `sandboxReady` indicates that the host saw both interpreter startup markers. Entry execution and output validity need separate checks.
* `timedOut` indicates that the probe deadline expired. Available standard streams contain only the captured prefix. Unfinished files are discarded. Completion and task correctness remain unknown. Compare with a smaller input or a longer permitted probe before diagnosing a hang.

## Revision and checks

- Use `retain` for an unchanged component or `catalogIds` for a versioned catalog entry. To make a derivative, provide `author[].deriveFrom` with the catalog ID or an existing component name. Choose a new `name` and describe the change in `summary`. For a local revision, use its existing `name` and omit `deriveFrom`.
- Use `body` and `description` to rewrite instructions, `files` to add or replace individual text files, `remove` for paths to drop, and [`changes` for exact fragments](diagnosis.md#revising-a-small-part-of-a-component). Unmentioned attachments stay in place. A service can provide a new `handler`.
- For unchanged originals add `copy` items with `catalogId`, the original `path` and an installation `target`. Paths are relative to the source root and the component directory respectively. The host copies the actual bytes. You can combine sources or edit the copied text with `changes`. The proposal preserves source references, applicable notices and prior component digests. The ZIP omits private revision summaries.
- Omit `requires` and `runtime` to inherit explicit requirements. A supplied `requires` replaces the component links. A supplied `runtime` replaces the component-level environment declaration, including requirements from `component.json`. Use `[]` and `{}` respectively to clear them. The host still parses the final files and checks the execution environment, permissions, paths, collisions and sensitive content. Use new examples to check whether scripts and instructions generalize.
- The [compiler check](../../customization/src/designer-scripts.ts) passes custom Python sources as data to a fixed checker in the [analysis sandbox](../../customization/src/analysis-tool.ts). It compiles without executing programs or importing their dependencies. A syntax error identifies the file and line. If isolation fails, the script proposal fails. The checker uses the actor's system Python and the analysis resource limits in [local setup](README.md#run-locally). Analysis-only interpreter and package overrides do not change the actor environment.

## Reading the evidence

When a package resolver runs, `analyze_python` and `propose_candidate` can return `packageDiagnostics`. Each invocation records the source, command arguments, exit status and available output. Local paths and temporary index URLs use placeholders. A draft's `preflightOperations` lists the installer actions, written files, any failed path and any rollbacks in the temporary project. Check failures and warnings before revising the declaration.

A `bind_delivery_probe` test can return `diagnostics` for the actual file operations and invocation. For a completed delivery, use `recall_project` with `runId` to list `deliveryAttempts`, then supply `runId` and the chosen `deliveryAttempt` number to inspect that installation. Access depends on current permissions. Use `read_tool_result` to page through long responses. The downloadable report omits raw command output.

A listing of available Skills establishes discovery. To check use, look for a complete read of the installed `SKILL.md` or the native Skill content loaded by the selected CLI. For an instruction, look for the native project context being loaded. For a reference or template, look for a complete read of its declared entry.

For MCP, check `executions` for `kind: "mcp"`, the expected component and tool, and `status: "succeeded"`. Only a successful native call to an advertised tool confirms use. A listing, a read of `SKILL.md`, a direct Python invocation or a model's claim is insufficient. OpenCode records the tool suffix it exposed, which can differ from the server's original spelling. Check the returned answer separately.

A successful compile establishes syntax only. During a trial the answering agent can run the installed script in the isolated workspace. A recorded `python3 .agents/skills/batch-add/scripts/add.py` invocation with exit code zero confirms successful execution of that command. Generic command labels, a Skill read or an answer alone leave script use unconfirmed. Check the result against the expected output and test new inputs independently.

The selected candidate ZIP includes `skills/<name>/SKILL.md`, scripts and the component file list in `manifest.json`. Check the delivery record for installation, Skill discovery, actual invocations and removal. An MCP installation check starts the server to inspect its tools. A separate task on the installed version can call tools and run scripts. Review every file and confirm the [target project's permissions and runtime](delivery.md#安装本地-mcp-服务) before installing elsewhere.

To exercise the offline fixtures from a temporary directory outside the checkout, set `repo` to the checkout path. Use Bash with Node.js 26. For native tests, set [the runtime paths](README.md#checks) and check the summary for skips. The fixtures serve synthetic model responses on loopback.

```sh
node --test "$repo"/customization/test/{designer*,components*}.test.ts
node --test "$repo"/customization/test/{codex-mcp,pi-actor,opencode-actor,opencode-verify,delivery,deploy}.test.ts
```
