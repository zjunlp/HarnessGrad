# Repository tasks

The built-in [repository provider](../../customization/src/environments/repository-component.ts) gives each attempt a separate writable `/repo` directory. The operator selects a local Git commit, allowed changes and optional post-submission checks. The actor sees the tracked files and allowed relative paths. The source directory, Git metadata, uncommitted changes and post-submission checks stay outside the mount.

## Register a task environment

Set `HG_CUSTOMIZATION_ENVIRONMENTS` to the absolute path of the operator's JSON file. Replace the example source and commit with a readable Git working tree root and the full commit ID from `git rev-parse HEAD`. Use a commit approved for the actor to read in full. Keep secrets and independent tests outside that commit.

```json
{
  "environments": [{
    "id": "repair-cli",
    "title": "Repair the command-line tool",
    "components": [{
      "id": "code",
      "type": "repository",
      "config": {
        "source": "/srv/fixtures/example",
        "commit": "0123456789abcdef0123456789abcdef01234567",
        "paths": ["src"],
        "files": [
          { "path": "src/main.py", "contains": ["from helpers import"], "excludes": ["TODO"] },
          { "path": "src/helpers.py" }
        ],
        "tests": [
          { "id": "uppercase", "entry": "src/main.py", "stdin": "apple\n", "stdout": "APPLE\n" },
          { "id": "count", "entry": "src/count.mjs", "stdin": "pear", "stdout": "4\n" }
        ],
        "limits": { "maxFiles": 500, "maxBytes": 8388608, "timeoutMs": 10000 }
      }
    }]
  }]
}
```

Select `repair-cli` as the task environment. The provider reads committed Git objects directly. It accepts regular files with Git modes `100644` or `100755` and rejects symlinks and submodules. The actor edits the private copy directly. No commit is necessary. Paths use forward slashes and are relative to the repository root.

- `paths` must contain at least one file or subtree. Use `["."]` for the whole tree. The provider checks the final changes after the actor stops. It cannot detect a temporary edit that was reverted.
- `requireChanges` defaults to true. Set it to false for read-only inspection tasks. It controls whether an unchanged submission can pass. It leaves the private copy writable.
- `files` checks each named file for existence. Optional `contains` and `excludes` arrays check literal UTF-8 byte sequences. Optional `sha256` checks all bytes against a lowercase hexadecimal digest. Optional `executable` checks the Git executable bit. A dependency declaration can be checked in a manifest. A CLI test can also exercise an actual import.
- `tests` entries require distinct IDs, an entry path and exact UTF-8 stdout, including any final newline. Standard input defaults to the empty string. `.js`, `.mjs` and `.cjs` use Node.js. Other entries default to Python. An explicit `runtime` of `node` or `python` overrides that choice.

Both check arrays are optional. Without either, the component only certifies capture, the allowed paths and the change requirement. Use a separate component or independent tests for functional acceptance.

## Optional checks initiated by the actor

On Linux an operator can enable `publicChecks: true` in the repository component configuration. This adds a `verify` operation. No test command or post-submission test list is needed. An actor can still use the ordinary terminal. To run an existing published test with the component named `code`, the actor can use either call below.

```bash
/bin/node /run/task-client.mjs env code verify '{"entry":"test_pack.py"}'
/bin/node /run/task-client.mjs env code verify '{"entry":"test_pack.py","runner":"unittest"}'
```

The entry must exist in the original approved commit and in the current working copy. Direct execution supports `.py`, `.js`, `.mjs` and `.cjs`. The optional `unittest` runner uses Python's standard library. The operation takes no shell command, extra arguments, custom stdin or expected output. Project-specific installers, external packages and test runners may need the ordinary terminal. The provider never looks up post-submission checks to decide what the actor can run.

The public runner does not mount dependencies specified by `verifyWith`. These are reserved for the restored checks after submission. Identical trees can produce different exits when they require those dependencies.

The provider snapshots regular files from the writable mount and runs the entry in a separate read-only copy with the repository's existing network, platform and resource restrictions. The snapshot uses directory descriptors under Linux `/proc/self/fd` and rejects links. Concurrent edits may yield a mixed snapshot. The exact copied bytes determine whether the tested tree matches the final submission. The tool reports process state and entry provenance. Use the terminal for diagnostic output.

The sealed `details.actorChecks` list and the field review's `actions.observedEnvironment[].repository.actorChecks` record the following facts in invocation order.

- `runner` is `python`, `node` or `unittest`. A direct script could be an application or a test.
- `state` is `zero` or `nonzero` for an observed process exit after trusted interpreter startup. `unfinished` means the interpreter started without a confirmed exit result. `unconfirmed` means startup was not verified. Rejected arguments produce a failed tool call without a process observation.
- `originalEntry` compares the executed entry's bytes and Git mode with the pinned commit. Its imports and dependencies may have changed.
- `sameSubmission` compares the entire tested file tree with the captured submission. It is determined only at collection.

The process observations contain no commands, arguments, paths, output or intermediate file content. The existing private operation journal binds requests and results by digest. A zero exit cannot establish that a meaningful test ran or verified every required behavior. Ordinary shell commands receive no process attribution through this mechanism. Absent observations give no evidence about commands executed outside the tool. After submission the service applies the operator’s checks under the original grading rules.

## Test a modified site

A later `web` component can serve a static site from the same attempt's mount. For a site in the repository root, use `paths` of `["index.html", "app.js"]` and place the following component after `code` in the same profile. Remove the unrelated CLI checks in the previous example.

```json
{
  "id": "preview",
  "type": "web",
  "needs": ["code"],
  "config": {
    "staticRoot": ".",
    "start": "/index.html",
    "checks": [{ "name": "ready", "selector": "#done", "text": "Ready", "expect": "required" }]
  }
}
```

Use the [offline Chromium installation](browser.md#运行离线测试). After editing the site, navigate to `/index.html` again. The browser verifies the loaded page against the final files. The repository provider keeps the copy available until component cleanup.

## Independent verification

The provider records the initial tree digest, reads the final ordinary files, checks paths and replays all changes against the captured base. Each CLI runs from a clean reconstruction mounted read-only at `/work` inside a separate Linux Bubblewrap namespace. Tests receive only their own input. Output comparisons, test IDs and expected values stay on the host. The verifier supplies no host credentials, external network or package installation step. Include required project modules in the approved commit or explicitly grant access to staged runtime dependencies.

To read a dependency supplied by an earlier `runtime` component named `rates`, add `"needs": ["rates"]` to the repository entry and `"verifyWith": ["rates"]` to its `config` alongside `tests`. A test can read the same payload as the actor at `/tools/rates/payload` and any dependencies packaged with that runtime under `/tools/rates/deps`. Each selected runtime is shared read-only with every configured test. Paths stay explicit. Python and Node receive no extra package search paths. The verifier checks the staged tree digests before and after testing and refuses altered dependencies. By default the verifier receives no actor mounts. Listing a component under `needs` alone only sets the ordering requirement.

Use a Bubblewrap build supporting `--disable-userns`, selected with `HG_BWRAP_BIN` if necessary. Python uses `/usr/bin/python3`, isolated startup and libseccomp. Node.js uses the service's Node 26 executable, its permission system and `/usr/bin/prlimit`. The provider binds the checks and verifier tool digests to the component identity. The host system libraries remain a deployment dependency.

A Python program receives just the script path in `sys.argv`. The launcher's own arguments are removed before entry. This allows normal argument parsing and `unittest.main()` without an extra test selector. The verifier source digest is part of the task environment lock and execution version. Start a new run to use a changed verifier. Previously sealed checks retain their recorded results.

All limits are positive integers. `maxFiles` and `maxBytes` bound the base and final trees. By default there is no file count cap and the byte cap follows Node's Base64 string limit. Choose smaller limits for the available memory and evidence storage. Use `gitTimeoutMs` per Git command and `timeoutMs` per test to set explicit deadlines. Both are optional. Test `outputBytes` defaults to 1 MiB per stream. The virtual address-space limit `memoryBytes` defaults to 256 MiB for Python and 2 GiB for Node. A supplied value applies to both runtimes.

An observed wrong result fails the component. An unmeasured test from a timeout, setup failure or output overflow prevents a pass. The report contains counts and omits test inputs, expected answers, stdout and stderr.

## Recover the changes

After successful capture, the sealed component report contains `details.commit`, `baseDigest`, `finalDigest`, `checks` and `changes`. The counts in `checks` cover file rules and CLI tests. Every deletion records a relative path and `kind: "delete"`. Additions and modifications record the path, `kind`, Git `mode`, SHA-256 and complete file bytes in `base64`. This includes binary replacements and newly created files. Review the verdict before using any stored changes. Treat downloaded code as untrusted.

For a verified reconstruction, use [repository-tree.ts](../../customization/src/environments/repository-tree.ts) from trusted service code with the original source, allowed paths and limits. Load `committedTree`, check `treeDigest` against `baseDigest`, call `applyChanges` and verify `finalDigest` before materializing with `withTree`. This preserves deletions and executable modes. The provider blocks exports containing recognized credentials or private paths. These checks cannot recognize every secret or encoding. Only use approved inputs and review changes before redistribution.

## Offline checks

Use an external temporary directory. Set the browser variables to include the Chromium checks.

```bash
repo="$PWD"
outside="$(mktemp -d /tmp/hg-repository-check.XXXXXXXX)"
cd "$outside"
TMPDIR="$outside" node --test "$repo"/customization/test/{repository-actions,repository-component,environment-repository}.test.ts
```

## Evidence in an independent review

An actor can invoke a command while editing its copy of the repository. Separately, the service restores the submitted changes over the pinned commit and checks the resulting files. In a field review, `actions.observedTools` describes the former when the adapter observed it. After grades open, `check.restoredChecks` reports the latter. The two answers to “were tests run?” can differ.

The service records counts of configured, completed and failed program checks separately from static file checks. A timeout leaves a program check unmeasured. `changedEntryRuns` counts completed checks whose entry file was changed in the submission. It counts invocations, so two checks sharing one modified entry count twice. The entry could be the program the user wanted changed. The count alone cannot show that a test was weakened or that unmodified entry files use unmodified dependencies.

The independent reviewer receives no hidden test names, arguments, expected values or private paths in this summary. The summary requires separate counts. A test run on a restored submission establishes what the service checked, with no implication that the actor ran that command earlier.
