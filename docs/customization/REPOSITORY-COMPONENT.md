# Repository tasks

The built-in [repository provider](../../customization/src/environments/repository-component.ts) gives each attempt a separate writable `/repo` directory. The operator selects a local Git commit, allowed changes and optional private checks. The actor sees the tracked files and allowed relative paths. The source directory, Git metadata, uncommitted changes and private checks stay outside the mount.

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

Use the [offline Chromium installation](BROWSER.md#运行离线测试). After editing the site, navigate to `/index.html` again. The browser verifies the loaded page against the final files. The repository provider keeps the copy available until component cleanup.

## Independent verification

The provider records the initial tree digest, reads the final ordinary files, checks paths and replays all changes against the captured base. Each CLI runs from a clean reconstruction mounted read-only at `/work` inside a separate Linux Bubblewrap namespace. Tests receive only their own input. Output comparisons, test IDs and expected values stay on the host. The verifier supplies no host credentials, external network or package installation step. Include required project modules in the approved commit or implement a separate trusted verification environment.

Use a Bubblewrap build supporting `--disable-userns`, selected with `HG_BWRAP_BIN` if necessary. Python uses `/usr/bin/python3`, isolated startup and libseccomp. Node.js uses the service's Node 26 executable, its permission system and `/usr/bin/prlimit`. The provider binds the checks and verifier tool digests to the component identity. The host system libraries remain a deployment dependency.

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
TMPDIR="$outside" node --test "$repo"/customization/test/{repository-component,environment-repository}.test.ts
```
