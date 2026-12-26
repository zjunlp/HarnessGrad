# Pi Harness

Install Pi on Linux with Bubblewrap.

```sh
HARNESS_DIR=$(harnessgrad harness install pi)
harnessgrad run --harness-path "$HARNESS_DIR" ...
```

The default release is [Pi v1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0).

- **Fixed (default, `--mode fixed`, Linux x86-64 or ARM64).** The installer verifies
  and uses the standalone release for the host CPU. The prepared manifest binds
  the extracted binary and its embedded Bun runtime read-only outside the
  candidate. The improve agent can edit the adapter.
- **Editable (`--mode editable`, Linux x86-64).** The installer verifies the upstream
  source archive and places it under `pi/` in the H0 harness. The improve agent
  can edit Pi itself. Each round launches its own TypeScript source with the
  upstream source resolver on the Node.js version recorded for the installation.
  New editable installations use Node.js `26.15.0` and npm `11.21.3`. Existing
  installations retain their recorded Node.js and npm versions. The installer
  runs `npm ci --ignore-scripts` against the upstream lockfile. The sandbox
  attaches dependencies read-only, and candidate preparation reuses the install
  cache offline.

To edit Pi source, use `harnessgrad harness install pi --mode editable`.
For a standalone answering runtime, `harnessgrad harness install pi --runtime-only`
prints the native runtime directory. Customization also needs a separate Pi npm
SDK for planning.

Use `--version 1.12.0` to select the release explicitly and `--install-root` to
choose a dedicated store outside the platform and temporary storage.
Omitting `--version` selects the latest verified release for the chosen mode.
On Linux x86-64, an exact unverified version prints a warning to stderr and
attempts installation. The release must provide the asset for the selected
mode and a GitHub SHA-256 digest. A successful version check still leaves the
installation marked unverified.

The adapter runs a fresh, one-shot Pi session for each native `files` task. It
routes Chat Completions through `HG_AGENT_BASE_URL`, selects `HG_AGENT_MODEL`,
and passes `HG_AGENT_API_KEY` to Pi through its task environment. Settings,
credentials, and session state are private to the task. Pi enables its native
read, bash, edit, and write tools. The adapter skips config and instructions
discovered from the task workspace or user environment, marketplace
extensions and MCP servers. It disables automatic compaction, retries, and
cache warming so measured usage comes from the recorded model turns.

Pi's model responses and completed tools become the standard `trace.jsonl`.
Shell return codes are recorded when Pi includes them in tool metadata.
Missing provider usage stays unknown. A text task can deliver its final reply
or a changed `answer.txt`. A file task must leave its declared files in the
working directory. The platform scores the result.

`HG_AGENT_BACKEND=mock` runs Pi against HarnessGrad's local
Chat Completions fixture for text and file submissions. The prepared manifest
selects the fixture for platform runs and smoke checks. `HG_AGENT_PI_TIMEOUT_S`
caps Pi's wall time within the platform deadline.
