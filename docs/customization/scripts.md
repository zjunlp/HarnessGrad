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

Imported Skills can also include Python sources under `lib/`, `src/` and `helpers/`, plus dependency declarations such as `scripts/requirements.txt`. These files remain read-only in `author`. Keep their original layout and use the invocation documented by the Skill. The host does not add these directories to `PYTHONPATH`. The host prepares declared packages before a trial. Script probes receive the selected component’s dependencies from the same lock.

Imported Skills can carry self-contained `.mjs` and `.cjs` helpers under `scripts/`, `lib/`, `src/` or `helpers/`. Codex, Pi, OpenCode and DeepSeek Harness can invoke them with Node.js in the isolated trial. Use supported built-ins or explicit relative imports of included scripts. The importer checks syntax and dependency declarations without running the code or installing npm packages. These files remain read-only in derived components. Use `probe_script` for isolated Python checks during development or independent review.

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

Set `runtime.harness` to `codex`, `pi`, `opencode` or `deepseek-harness` only when the component depends on that harness. The `python` setting accepts major, exact minor or minimum minor versions such as `3`, `3.10` and `>=3.9`. The host uses the fixed system Python. Python Skills and tools may declare third-party dependencies. Derived versions keep upstream requirements. Local MCP servers use the standard library only.

### Dependency scope and probes

Declare distributions and version constraints in `runtime.packages`, for example `{"packages":["sample-data>=2,<3"]}`, or in a PEP 723 script block using `dependencies` and `requires-python`. The host combines these with component declarations and supported requirements files. Replacing a script changes only its own requirements. A package independently declared by the component remains required. The host prepares a separate set for each component. A missing package can prevent execution while leaving the component available for inspection. The analysis tool accepts its own `packages` list and uses the configured analysis interpreter. Preparing one of these environments does not install packages into the baseline harness or the evaluator.

By default the host checks the operator's preinstalled packages first, then the verified cache and an explicitly enabled wheel source. Wheel resolution uses trusted `uv` on the host PATH and accepts compatible wheels and their transitive dependencies. It skips source builds and component installation commands. The scripts themselves have no network or installation privileges.

To check installation before a full trial, pass `test: false` to `propose_candidate`. With third-party Python packages, the host prepares a clean temporary project with the installer and verifies the dependency and launcher files. It uses declared packages and checked cache entries, without importing research directories or executing the plugin. Read `prerequisites` in the result or use `list_candidates` with the saved candidate number.

If the result lists a preinstallation, the target machine needs the same package files at install time. To try a wheel for one component, include its name in `wheelComponents`. For example, a candidate containing only `table-export` can be checked again with the following request.

```json
{
  "retain": ["table-export"],
  "wheelComponents": ["table-export"],
  "test": false,
  "reason": "Check whether the exporter can be installed using wheels alone."
}
```

List all unchanged components in `retain`. List only the ones that require wheels in `wheelComponents`. This selection grants no permission to query an index. A refresh of a wheel selection continues to use wheels. A usable installation still needs a script or harness trial to establish actual behavior.

| Operator setting | Scope |
| --- | --- |
| `HG_CUSTOMIZATION_SKILL_PACKAGES` | Optional colon-separated absolute paths to dedicated directories of **installed** distributions for the system Python. Declare every required distribution explicitly, including indirect dependencies. Keep conflicting versions in separate stores and pin the desired one. Ambiguous matches cannot select a store. |
| `HG_CUSTOMIZATION_WHEELHOUSE` | Absolute path to a trusted directory of **wheel files**. Resolution is offline. This takes precedence over the public index. Include compatible wheels for the complete dependency tree. |
| `HG_CUSTOMIZATION_WHEEL_INDEX=https://pypi.org/simple` | Opt in to the public index and wheel files from `files.pythonhosted.org`. Each index query and download, including indirect ones, requires outbound permission. No redirect, third-party index, custom authentication or component-specified URL is accepted. |

Enabling a public source does not authorize disclosure of package names. A session restricted by internal material may use local resources. The host may look up the original package requests of a fixed public download from a supported discovery provider, GitHub or a public index. It verifies the stored version and declarations before each request. For a deployment-managed catalog, set `"allowPackageLookup": true` on a specific entry in `HG_CUSTOMIZATION_CATALOG_DIR/index.json` to permit lookup of its original declarations. Local directory imports and uploaded ZIPs use local resources only. Editing a component does not transfer a lookup grant to new requests. Disabling tool network access stops all online lookup. The deployment command needs an explicit [download option](delivery.md) to fetch missing wheels.

If preparation fails, `propose_candidate` returns a draft with a `preparationError`. Inspect or edit the draft, or use `retain` on a new proposal to retry with the same declarations. An unprepared draft cannot answer a task, run a script probe, or become the selected installation. Changing instructions alone keeps the previously tested dependencies. A direct replacement comparison uses preinstalled packages or a verified local cache. It never fetches a new package set for an existing version.

The lightweight archive carries the dependency lock. It identifies the interpreter, script entries, exact installed payload digests and, for wheels, the source, platform and resolved versions. A new resolution can be requested with `refreshDependencies` on `propose_candidate`. A change to the dependency lock requires a separate trial. Rebuilding an existing version checks the actual bytes against the original lock. A local wheelhouse can restore a matching public-index lock offline. A local wheelhouse lock does not authorize sending package names to a public index.

The host stores wheel resolutions in `wheel-cache/` under its customization data directory. Treat it as private runtime data. The offline backup excludes this cache. Keep the exact wheels or the installed package stores available for restoration. A cache miss during execution does not start a download. Prepare the original dependencies before retrying.

During a trial the runner copies selected files from each distribution's `RECORD` into a private read-only snapshot, checking file content, relative paths and the interpreter against the execution lock. The supported records describe installed files within the store. Paths outside the store fail validation. Bytecode, hooks, and installer metadata other than `METADATA` stay out. Without a `RECORD`, provide a pure Python module or package directory named after the normalized distribution with underscores. Use `RECORD` for other import names. Record the content hash of the selected bytes even when an upstream version is unchanged.

After automatic installation, use the project launcher shown in the installation receipt to start the harness. A direct `python3 .agents/skills/<name>/<path>` call selects that component's packages. An absolute interpreter such as `/usr/bin/python3` bypasses the PATH selector. Standalone Python snippets get no component search path. The shared terminal can read other approved components' staged files. Keep mutually untrusted components in separate environments. Matching metadata alone cannot establish importability or correct answers.

After saving a public candidate with `test: false`, the planner can run `probe_script` before a full trial. For the example above, the request below prints the sum. Candidate 0 denotes the original.

```json
{"candidate":1,"component":"batch-add","path":"scripts/add.py","argv":["2","5"]}
```

For a public development case with text or binary files, pass `example: 1` for the first case, or its one-based number. The tool supplies the public inputs, requested output paths and declared encodings. Omit `inputs` and `outputs` in that mode. Pass any filenames required by the script in `argv`. The probe does not receive reference files or graders. This probe only stages the files. Run a full trial for interactions with a live task environment.

An invalid component or entry returns `availableEntries` with valid component and path pairs for this candidate. Text outputs appear in `artifacts`. Each declared binary output in `binaryArtifacts` exposes only its byte count and SHA-256 digest. A script can print a short diagnostic when a format-specific check is needed.

For a custom probe, use `stdin` for text, `inputs` for a map of read-only UTF-8 files, and `outputs` for the paths to collect. Inputs and outputs are relative to a new `/work`. A tool must use its declared entry. The probe runs a separate process using the system Python, the component's own approved packages and explicitly referenced component files. It applies the analysis memory, output and timeout limits, disables sockets and subprocesses, and keeps the analysis-only Python and package overrides out. Only public test data belongs in these arguments. No saved case, reference or evaluator is implicitly passed.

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

Once the host attempts to launch the sandbox, the reply includes `timing` even on failure. A request rejected before launch has no measured time.

* `requestedMs`, `operatorMs` and `limitMs` give the requested, configured and effective probe limits. A missing limit is `null`.
* `durationMs` measures elapsed wall time from arming the timer through process and pipe closure. It includes startup and file collection, excludes dependency staging and can exceed the limit during cleanup.
* `sandboxReady` indicates that the host saw both interpreter startup markers. Entry execution and output validity need separate checks.
* `timedOut` indicates that the probe deadline expired. Partial output and files are discarded. Completion and task correctness remain unknown. Compare with a smaller input or a longer permitted probe before diagnosing a hang.

## Revision and checks

- Use `retain` to keep a component unchanged. To revise one, submit its name and complete replacement text in `author`. A supplied `files` map replaces that kind's editable files. For `skill` and `tool`, include all scripts to keep. For `reference`, `template` and `mcp`, omitting the payload on a same-kind text revision reuses the prior files. To regenerate a service, submit a new `handler`. Existing same-kind `requires` and `runtime` persist unless replaced. Use `[]` and `{}` respectively to clear editable requirements. Derivatives preserve imported package requirements and detected dependencies.
- Select compatible packages by versioned `catalogIds`. To create a derivative, set `author[].deriveFrom` to a catalog ID or a previous component name with recorded provenance. Choose a new name and describe the change in `summary`. The writer preserves source license notices and reuses applicable attachments until replaced. Further edits by name preserve `derivedFrom` and append the predecessor's name and content digest to `history`. The ZIP omits private revision summaries. Review upstream permissions before modifying or distributing files.
- The [proposal parser](../../customization/src/designer.ts) and [delivery checks](../../customization/src/delivery.ts) reject invalid paths, collisions, malformed text and attempts to overwrite catalog Skills. The parser checks sensitive content separately from literal copies of public examples.
- You can use a shared label or a fallback message inside a rule, a template or a conditional branch. The parser checks for whole example inputs or answers in fields, replacement text, standalone rows and multiline blocks. For file tasks it checks the payloads. It also checks Python scripts and MCP handlers that only output a single literal. Review code and rules for case-specific logic and try fresh inputs to test generalization.
- The [compiler check](../../customization/src/designer-scripts.ts) passes custom Python sources as data to a fixed checker in the [analysis sandbox](../../customization/src/analysis-tool.ts). It compiles without executing programs or importing their dependencies. A syntax error identifies the file and line. If isolation fails, the script proposal fails. The checker uses the actor's system Python and the analysis resource limits in [local setup](README.md#run-locally). Analysis-only interpreter and package overrides do not change the actor environment.

## Reading the evidence

A listing of available Skills establishes discovery. To check use, look for a complete read of the installed `SKILL.md` or the native Skill content loaded by the selected CLI. For an instruction, look for the native project context being loaded. For a reference or template, look for a complete read of its declared entry.

For MCP, check `executions` for `kind: "mcp"`, the expected component and tool, and `status: "succeeded"`. Only a successful native call to an advertised tool confirms use. A listing, a read of `SKILL.md`, a direct Python invocation or a model's claim is insufficient. OpenCode records the tool suffix it exposed, which can differ from the server's original spelling. Check the returned answer separately.

A successful compile establishes syntax only. During a trial the answering agent can run the installed script in the isolated workspace. A recorded `python3 .agents/skills/batch-add/scripts/add.py` invocation with exit code zero confirms successful execution of that command. Generic command labels, a Skill read or an answer alone leave script use unconfirmed. Check the result against the expected output and test new inputs independently.

The selected candidate ZIP includes `skills/<name>/SKILL.md`, scripts and the component file list in `manifest.json`. Check the delivery record for installation, Skill discovery, actual invocations and removal. An MCP installation check starts the server to inspect its tools. A separate task on the installed version can call tools and run scripts. Review every file and confirm the [target project's permissions and runtime](delivery.md#安装本地-mcp-服务) before installing elsewhere.

To exercise the offline fixtures from a temporary directory outside the checkout, set `repo` to the checkout path. Use Bash with Node.js 26. For native tests, set [the runtime paths](README.md#checks) and check the summary for skips. The fixtures serve synthetic model responses on loopback.

```sh
node --test "$repo"/customization/test/{designer*,components*}.test.ts
node --test "$repo"/customization/test/{codex-mcp,pi-actor,opencode-actor,opencode-verify,delivery,deploy}.test.ts
```
