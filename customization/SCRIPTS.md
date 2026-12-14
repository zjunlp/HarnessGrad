# Skills and shared Python tools

Each component installs in its own `.agents/skills/<name>/` directory with a `SKILL.md`. Use a text Skill for instructions and a local Python helper for calculations specific to that Skill. When multiple Skills need the same operation, publish one entry point as a separate `tool` component.

## Example proposal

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

The service creates `SKILL.md` from the submitted fields. Each optional `files` entry is a nonempty text file at a Skill-relative `scripts/*.py` path. Nested directories are allowed. Explain how to provide input, interpret output and handle errors. Prefer a direct `python3 .agents/skills/<name>/scripts/<file>.py` command and use a scratch input file for large data. The writer adds a missing install path when the entry is clear. It never invents CLI arguments. For a shared tool with several scripts, declare the public `entry` explicitly.

Write for fresh inputs with the standard library. Keep credentials, host paths, network calls, subprocesses, example records and answers out of source.

## Assembly and removal

The [assembler](src/components.ts) resolves required components from the proposal, the preceding candidate and then the available catalog. If multiple catalog entries match, select the intended version explicitly with `catalogIds`. Assembly keeps the proposal order and includes each shared tool once. Missing required components, cycles, conflicting pins and conflicting runtime requirements block a trial. Literal cross-component script calls must use the target tool's declared `entry` and appear in a consumer with a matching `requires` declaration. Dynamic calls are outside this check.

Omit `sha256` in a new dependency to pin the resolved component automatically. The digest covers its installed content, entry point, runtime and dependency pins. A retained consumer keeps its original pins. To accept a changed tool, submit a revised consumer with its complete `requires` list and omit the old pin for that tool. A pin on an optional dependency survives its removal.

Optional dependencies are included only when selected or required elsewhere. A consumer must describe its fallback. In the example, removing `batch-add` while `batch-report` remains fails because that consumer requires the tool. After removing `batch-report`, the reviewer can run with or without the tool. Removal normally keeps all other components. With `pruneUnusedTools` enabled, removal also discards tools that lose their last user in that operation. Originally independent tools stay installed.

Use `runtime.harness` to declare an actual dependency on `codex` or `pi`. The `python` setting accepts major, exact minor or minimum minor versions such as `3`, `3.10` and `>=3.9`. The answering sandboxes provide system Python and its standard library. Declaring required third-party `packages` returns an explicit incompatibility. The service does not run an installer.

## Revision and checks

- Use `retain` to keep a component unchanged. To revise one, submit its name and complete replacement text in `author`. Include the full set of scripts to keep. Omitted scripts disappear, so remove stale instructions too. Existing `requires` and `runtime` persist unless replaced. Use `[]` and `{}` respectively to clear them.
- Select original packages by versioned `catalogIds`. To create a derivative, set `author[].deriveFrom` to a catalog ID or a previous component name with recorded provenance. Choose a new name and describe the change in `summary`. Specifying `deriveFrom` inherits source scripts unless a replacement `files` map is supplied. Non-script attachments, including license notices, stay with the component. Further edits by name preserve `derivedFrom` and append the predecessor's name and content digest to `history`. The ZIP omits private revision summaries. Review upstream permissions before modifying or distributing files.
- The [proposal parser](src/designer.ts) and [delivery checks](src/delivery.ts) reject invalid paths, collisions, malformed text and attempts to overwrite catalog Skills. Checks for sensitive content and literal copies of public examples catch some mistakes. Review source for hard-coded cases and unsafe behavior.
- The [compiler check](src/designer-scripts.ts) passes custom Python sources as data to a fixed checker in the [analysis sandbox](src/analysis-tool.ts). It compiles without executing programs or importing their dependencies. A syntax error identifies the file and line. If isolation fails, the script proposal fails. The checker uses the actor's system Python and the analysis resource limits in [local setup](README.md#run-locally). Analysis-only interpreter and package overrides do not change the actor environment.

## Reading the evidence

A successful compile establishes syntax only. During a trial the answering agent can run the installed script inside its isolated workspace. A recorded command such as `python3 batch-add/scripts/add.py` with exit code zero establishes that invocation completed successfully. Generic command labels, a Skill read or an answer alone leave script use unconfirmed. Check the result against the expected output and test new inputs independently.

The selected candidate ZIP includes `skills/<name>/SKILL.md`, the script files and the component file list in `manifest.json`. Delivery verifies the archived bytes and checks Skill discovery in a clean project. **The public task replay after reinstallation can execute the delivered scripts** in the isolated answering environment. Review every file before installing or executing generated code elsewhere. The preview's sandbox does not travel with the ZIP.

To exercise the offline fixtures from a temporary directory outside the checkout, set `repo` to the checkout path and run `node --test "$repo"/customization/test/{designer*,components*}.test.ts` in Bash with Node.js 26. Set `HG_CODEX_BIN` and `HG_CUSTOMIZATION_PI_BIN` for the native tests. The fixtures serve synthetic model responses on loopback.
