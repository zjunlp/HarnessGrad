# Codex Harness installation preparation

This directory contains the HarnessGrad adapter template. It runs a separately
installed Codex CLI.

## Install a dedicated copy

The installer requires Linux x86-64, Bubblewrap, and network access.

```sh
harnessgrad harness install codex
```

Use the printed Harness directory with `harnessgrad run --harness-path`.
Without `--version`, the installer selects the latest verified CLI release
from `harnessgrad harness list --available` (currently `0.178.0`) and reports it on stderr.
Use `--version` to pin the CLI release or `--install-root` to choose another
store. [harness.json](harness.json) declares the adapter version.

For a standalone answering runtime, `harnessgrad harness install codex --runtime-only`
prints the runtime directory. Customization can discover either installation.

Run the same install command with an explicit CLI version to refresh an existing
Harness when the adapter template advances. The installer reuses the prepared CLI
and dependencies and keeps the old adapter copy available for pinned runs.

Each release has its own npm lockfile and runtime binding. For verified releases,
the installer checks the launcher and Linux native package against the recorded
archive digests. An explicit unverified release uses the lockfile integrity and
an isolated version probe. Installation disables npm lifecycle scripts.

## Bind an existing installation

From the checkout root, copy the template to a new directory outside the checkout
and prepare it for the local Codex installation.

```sh
cp -a base_harness/codex /path/to/new-codex-harness
python3 tools/configure_codex_harness.py /path/to/new-codex-harness
```

The tool checks explicit `--command` or `--codex` first, then
`HG_AGENT_CODEX_COMMAND`, `HG_AGENT_CODEX`, and `PATH`. The worktree `.env`
overrides the main checkout's `.env`, and process settings override both.

### Runtime bindings

The preparation tool checks `codex --version` on the host and in network-isolated
Bubblewrap with a fresh home. With matching versions it updates `runtime_paths`
and `_codex_runtime` together in the copy's manifest. Tasks record the selected
runtime in `trace.jsonl`. A conflicting override or a changed bound file requires
fresh preparation.

- A standalone alias binds its physical executable. If it has companion
  executables such as `codex-exec-server`, preparation binds its dedicated `bin/`
  directory.
- An npm launcher binds Node, the launcher script, and installed Codex packages.
  Use `--node` to select a dedicated Node distribution. System Node prefixes such
  as `/usr` and `/usr/local` are refused as runtime bindings.
- For a custom wrapper, pass its arguments with `--command` and declare additional
  read-only dependencies with `--runtime`. The wrapper must forward `--version`
  and `exec` arguments. A Python virtualenv binding includes its base interpreter.

Keep runtime installations outside `/tmp`, the checkout, and the Harness copy.
Preparation and admission require `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`,
`LD_AUDIT`, and `LD_LIBRARY_PATH` to be unset or empty.

Supported native binaries and npm launchers record the identity of their declared
runtime files and physical link targets. A wrapper with only selected-file checks
can run with measurement cache reuse disabled. Host libraries and sandbox image
tools are part of the execution environment. Measure a fresh baseline for
comparisons with a new binding.

## Optional isolated task execution

`HG_CODEX_CONTAINER_PYTHON=platform` runs the standard-library-only Codex
adapter with the platform interpreter on container images whose Python is too
old. The adapter must have a bound Codex runtime and no install steps.

`HG_CODEX_TASK_RELAY=1` lets the host supply a per-task credential for
network-isolated Codex tasks. The container route also requires the platform
interpreter option and forwards provider requests over a mounted Unix socket.
The host must be able to reach the configured provider. Both options are
disabled by default.

## Task behavior

For text tasks, the adapter prefers a fresh, nonblank `answer.txt` and falls back
to the CLI's final message. If Codex completes successfully without either, the
adapter records a missing submission and preserves exit code zero. Unreadable
output, or an untouched nonblank input answer with no final message, is an
execution failure. File tasks use their declared output paths.

Each task uses a private `CODEX_HOME`, `HOME`, and `XDG_CONFIG_HOME`. The platform
supplies the model, endpoint, and credentials through `HG_AGENT_*`. Codex uses
its defaults for the selected model's context window, automatic compaction
threshold, and reasoning effort. In improve-harness experiments, the improver
can set any of these in `MODEL_OVERRIDES` in the candidate's `agent.py`.
Entries set to `None` are omitted from the generated Codex configuration.

When the trace detects a child session with incomplete usage, it records the
parent usage and marks the total unknown. A timeout reaps Codex and its owned
extension processes.

## Candidate-owned native extension resources

The adapter copies candidate-owned `AGENTS.md`, `config.toml`, `instructions.md`,
`compact.md`, and the `skills/`, `agents/`, `rules/`, `hooks/`, `plugins/`,
`prompts/`, `servers/`, `tools/`, and `output-styles/` directories. It rejects
symbolic links and credential filenames such as `auth.json` and `.env`.

Use the selected CLI's native `config.toml` options for instructions, hooks, MCP
servers, and `agents.<role>.config_file`. Relative role paths resolve within the
task-local resource directory. `${HARNESS_ROOT}` expands to that directory before
TOML parsing, and shell hooks can use `$CODEX_HOME`. Platform model and sandbox
settings are reserved. Staging a prompt or output style makes it available to the
task. Its use depends on the selected CLI's configuration and instructions.

See the [plugin guide](../../docs/harness-plugins.md#codex-marketplace-installation)
for plugins installed through HarnessGrad. For manual configuration, place
`.agents/plugins/marketplace.json` under a staged directory such as `plugins/`.
Declare its `[marketplaces.<name>]` with `source_type = "local"` and a `source`
pointing to that staged directory, such as `${HARNESS_ROOT}/plugins`. Enable the
exact `[plugins."name@marketplace"]` entry. The marketplace's plugin paths must
stay within its local directory. Installation receipts appear in the task trace.

### Developer verification

For developer checks, the [native resource probe](../../tests/quality/test_codex_surfaces.py)
uses local model and MCP fixtures to exercise resource loading, including skills,
hooks, native plugins, and subagents. Use `--seed` to create a fixture and
`--candidate` to verify it. Pass `--native` with the Codex executable and use
`--help` for the remaining options. See
[qualification evidence](../../docs/harness-editable-surfaces.md#qualification-evidence)
for what to record when verifying a change.
