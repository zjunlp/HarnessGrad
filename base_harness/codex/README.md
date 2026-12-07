# Codex Harness installation preparation

The checked-in Harness is a portable adapter template. Codex itself is an external,
read-only installation.

## Install a dedicated copy

On Linux x86-64 with Bubblewrap and network access, use the HarnessGrad installer.
It uses Node.js 24.22.2 and npm 11.19.1 to install the npm launcher and its Linux
x64 native package into a dedicated runtime store. It checks both archive
digests against the release recipe and installs from the npm lockfile with
lifecycle scripts disabled.

```sh
harnessgrad harness install codex --version 0.169.0
HARNESS_DIR=$(harnessgrad harness install codex)
```

Use the printed directory with `harnessgrad run --harness-path`. Omitting
`--version` selects the latest verified Codex release listed by `harnessgrad
harness list`, currently `0.172.0`, and reports the choice on stderr. Use
`--install-root` to choose a dedicated store outside the platform checkout and
shared temporary directories. By default the store is `harnessgrad/base-harnesses`
under the user data directory. Each release has its own package lock and binding.

An explicit unverified `X.Y.Z` release is attempted with a warning and a
network-isolated version probe. Its npm launcher and Linux x64 payload must match
the exact version and digests in the lockfile. Running a task also requires the
release to work with the Codex adapter.

## Bind an existing installation

Copy the Harness, then prepare that copy before measurement.

```sh
cp -a base_harness/codex /path/to/codex-harness-copy
python3 tools/configure_codex_harness.py /path/to/codex-harness-copy
```

With no override, preparation discovers `codex` on `PATH` once. To choose a particular
installation, pass `--codex /path/to/codex`. The precedence is explicit `--command`
or `--codex`, then `HG_AGENT_CODEX_COMMAND`, then `HG_AGENT_CODEX`, then `PATH`.
The tool reads the shared main checkout `.env`, a worktree `.env` if present, and
the process environment in that order. Explicit command-line choices win.

Preparation resolves the command, derives the installation bindings, and runs
`--version` with a fresh HOME on the host and in a network-isolated native sandbox.
It requires bubblewrap and compatible host runtime dependencies. The probe environment
excludes model credentials and personal Codex configuration. Both version probes must agree
before one complete `harness.json` is atomically replaced. Preparation does not
install or upgrade Codex and makes no model calls.

The manifest's `runtime_paths` and adapter-owned `_codex_runtime` record are written
together. The record contains the selected argv, version, file hashes and executable
search directories. It is part of the candidate's source identity. Tasks use this
same argv even if PATH changes, verify the recorded files, and report the runtime
record in `trace.jsonl`. An unprepared template, missing executable, changed file,
different override or inconsistent binding declaration fails with a preparation
diagnostic; it does not select a different installation.

Native Codex aliases resolve to their physical executable. Standalone releases with
`codex-exec-server` / `codex-code-mode-host` bind their dedicated `bin/` directory;
single executables bind only their files, including when placed directly in HOME.
No entire user HOME or `.codex` configuration directory is inferred as a runtime.
The adapter still creates a private per-task `CODEX_HOME` and obtains its model and
credentials from `HG_AGENT_*`. Daily `OPENAI_*` / `CODEX_*` settings and credentials
for other model roles are excluded from the CLI environment.

An npm launcher is expanded into an explicit Node-and-script command. Its Codex
package and any installed `@openai/codex-*` native packages are included, covering
both nested and hoisted npm layouts. Select a dedicated Node distribution with
`--node /path/to/node-prefix/bin/node` if the launcher's Node is not already on PATH.
System Node prefixes are refused because binding `/usr` or `/usr/local` would cover
the task image's own tools. Complete runtime installations must be outside `/tmp`,
which the native sandbox hides, and must not overlap the platform or Harness copy.
Shared temporary roots and broad system/user directory bindings are also refused.

For a custom wrapper, use an argv-style command and declare additional dependencies:

```sh
python3 tools/configure_codex_harness.py /path/to/codex-harness-copy \
  --command '/path/to/venv/bin/python /path/to/wrapper.py' \
  --runtime /path/to/wrapper-dependencies
```

Arguments naming existing files are made absolute. Python virtualenv executable
symlink spelling is preserved; the venv and its base interpreter are included.
The wrapper must forward `--version` and the adapter's `exec` arguments. Matching
`HG_AGENT_CODEX_COMMAND` / `HG_AGENT_CODEX` values can remain set, including relative
or bare choices used during preparation. Changing the choice requires preparing
matching bindings again. Additional `--runtime` entries are read-only; use them only
for runtime dependencies, not personal credentials.

Supported Linux ELF native and exact Node-and-script npm installations now record
the bytes and modes of their declared runtime contents, including physical link
targets. Git metadata is excluded. A companion link redirected to equal bytes at
another physical path requires preparation again. Unknown, script and parameter
wrappers retain their selected-file checks and are explicitly noncacheable.

Preparation and admission require `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`,
`LD_AUDIT` and `LD_LIBRARY_PATH` to be unset or empty. Task CLI children remove
these ambient loader inputs. Configure dependency bindings with `--runtime`
instead of relying on undeclared startup modules or library search paths.

Cache lookup, H0, retained checkpoints and progress recovery re-admit the current
installation and require matching recorded evidence. Old partial records remain
readable but cannot authorize score reuse. Prepare a new Harness copy and use a
fresh run ID to measure it; do not rewrite historical manifests or receipts.

The content scope covers declared application/runtime files. Host OS libraries,
shell tools and compatibility with a task image remain platform capabilities,
not a hermetic machine image or proof that a model-backed task will succeed.

The task defines its own deliverable; the adapter does not require every task to
modify a file. Native delegation depends on the installed CLI and its configuration.
When a child session is detected but complete child usage is unavailable, the trace
retains observed parent usage and marks the total unknown. Use a fresh baseline
after this adapter change.

## Candidate-owned native extension resources

The adapter stages the following owned resources into its fresh task-local
`CODEX_HOME`: `AGENTS.md`, `config.toml`, `instructions.md`, `compact.md`, and the
`skills/`, `agents/`, `rules/`, `hooks/`, `plugins/`, `prompts/`, `servers/`, `tools/`
and `output-styles/` directories. Native Codex remains the executing runtime.
Links escaping the candidate and credential files are refused. Per-task `HOME`
and `XDG_CONFIG_HOME` are also isolated so native discovery cannot import the
operator's skills or instructions.

Use native Codex TOML in candidate `config.toml`, for example
`developer_instructions`, native `hooks`, `mcp_servers`, `agents.<role>.config_file`,
`skills` and native plugin/marketplace declarations supported by the pinned CLI.
Relative role files resolve within the task-local resource home. The explicit
`${HARNESS_ROOT}` token expands to that home before TOML parsing, so MCP argument
paths can refer to copied server scripts. Shell hooks can use `$CODEX_HOME`.
Task credentials, selected model/provider, sandbox policy and experiment resource
settings are supplied by the platform and cannot be changed through this file
or an agent role file. Candidate hooks are executed only within this explicitly
selected experiment, using native Codex's hook-trust bypass for that invocation.
The trace records source hashes for every staged resource; this identity is not
proof of loading or behavior by itself.

HarnessGrad installs plugin-provided Skills through Codex's native plugin
loader when the installed package records a `codex_plugin` ID in
`harnessgrad-plugins.json`. The adapter reads the assembled marketplaces under
`plugins/.harnessgrad-marketplaces/` and enables those IDs in the task-local
configuration. Candidate-owned loose Skills and manually configured plugins
also load through Codex. The adapter rejects conflicting marketplace sources
and duplicate manual registrations of installed plugins.

Codex versions differ in their native extension vocabulary. In particular,
non-interactive `exec` does not provide Claude Code's LSP declaration or a
universal slash-command/output-style extension API. Files in `prompts/` and
`output-styles/` must be referenced through native instructions/configuration
supported by the selected CLI; simply adding a file does not establish effect.

Native local plugins require a candidate-local marketplace. Put its standard
`.agents/plugins/marketplace.json` under a copied resource directory (for example
`plugins/`), declare a `[marketplaces.<name>]` row with `source_type = "local"`
and `source = "${HARNESS_ROOT}/plugins"`, and enable the exact native
`[plugins."name@marketplace"]` ID. The adapter runs native
`codex plugin marketplace add` and `codex plugin add` into the private home.
Marketplace entries must select owned local plugin directories; remote package
acquisition is a separate trusted dependency-preparation operation. Native
plugin installation receipts are retained in the trace. Hooks contributed by
these explicitly selected plugins receive the same per-invocation trust
handling as configured hooks. On timeout, the adapter kills its owned native
process group, including command hooks and stdio MCP descendants.

The native effect qualification is executable as:

```sh
python3 tests/quality/test_codex_surfaces.py --seed /var/tmp/codex-candidate --marker HG_INITIAL
python3 tests/quality/test_codex_surfaces.py --candidate /var/tmp/codex-candidate --marker HG_INITIAL --receipt /var/tmp/codex-effects.json
```

This binds the installed native Codex (tested with `0.166.0`), checks its version
on the host and in the native sandbox, then invokes the complete candidate
adapter against local Responses and stdio MCP controls. It checks instruction
and config messages, skill discovery and a real read, configured and plugin
hooks, native plugin skill discovery, an actual MCP call, custom subagent
execution, and a denied command from a native rule. The provider responses and
usage in this control are authored test fixtures, not paid-model evidence.
A real Meta-agent edit must additionally produce the new resource bytes, which
are qualified with the same probe and a different expected marker. This version
changes native resource loading and user-home isolation; historical experiments
retain their recorded adapter, and new comparisons require a fresh baseline.
