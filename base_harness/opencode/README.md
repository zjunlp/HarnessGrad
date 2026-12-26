# OpenCode Harness

Install OpenCode v2 on Linux x86-64 with Bubblewrap.

```sh
HARNESS_DIR=$(harnessgrad harness install opencode)
```

Use the printed directory with `harnessgrad run --harness-path`. Omitting
`--version` selects the latest verified release for the selected mode, currently
`2.6.7`. To pin an older release, use `--version 2.4.1`.
`--install-root` overrides `HG_HARNESS_INSTALL_ROOT`. The default store
is `harnessgrad/base-harnesses` under the user data directory.

**Fixed** is the default (`--mode fixed`). It installs a Linux x86-64 executable
from GitHub Releases. Verified versions are `2.2.6`, `2.2.7`, `2.3.0`,
`2.4.0`, `2.4.1`, `2.4.2`, `2.4.3`, `2.4.4`, `2.4.5`, `2.5.0`, `2.5.1`, `2.6.6`, and `2.6.7`.
The installer verifies the archive and executable and probes the CLI version
with network access disabled. Evaluation mounts the executable read-only, and the
candidate contains the adapter.

**Editable.** Run `harnessgrad harness install opencode --mode editable`.
The installer verifies the source archive, prepares
Bun 1.4.4 and populates a dependency store using the upstream lockfile. The H0
candidate contains OpenCode source in `opencode/`, where the improve agent can
edit it. Evaluation uses the current candidate's TypeScript and mounts Bun and
the prepared dependencies read-only. TypeScript edits can reuse that store.
The installer materializes internal source file links for portable snapshots.
Both source preparation and the CLI run use locked dependencies. Evaluation
requires a sandbox and uses no package downloads.

Verification is tracked per installation mode. Run
`harnessgrad harness list --available` to check which modes have been verified
for a release. If the release is unverified for the selected mode, the
installer prints a warning and proceeds without a confirmation prompt.

Existing v2 native npm installations can be selected from their recorded
installation directories. To bind one manually, run
`python3 tools/configure_opencode_harness.py "$HARNESS_DIR" --opencode "$OPENCODE_BIN"`.
`OPENCODE_BIN` points to the Linux x86-64 ELF executable at `bin/opencode` inside
its native npm package, with `package.json` at the package root.

The adapter uses `run --format json` for tool events and `session export` for
the final answer and usage. It keeps OpenCode's configuration and state local
to the task and passes the task's model endpoint and credential. Set
`HG_AGENT_OPENCODE_WIRE` to `responses` for a Responses endpoint. The default
transport is Chat Completions (`chat`). The platform records the effective
transport in the measurement's runtime identity. Cache reuse, H0 reuse, and
resume require a matching transport. If the recorded runtime identity omits
the transport, start a new run and measure again.

Start a new run when switching versions or installation modes. Historical schema 2
source bindings require the original platform revision to resume.

The adapter records native parent and child sessions separately. The parent
session supplies the final answer. Token usage is combined when the complete
session tree is available.

## Versioned native resources

The candidate may contain `AGENTS.md`, `opencode.json`, and an `.opencode/`
resource directory. The adapter copies the selected candidate's resources into
that task's isolated `OPENCODE_CONFIG_DIR`; native project discovery stays
disabled, so a task workspace or the operator's home cannot silently substitute
another extension version. `trace.jsonl` records each candidate resource's
SHA-256 and the selected native release.

Supported native resource locations are:

| Resource | Candidate location |
| --- | --- |
| Ambient instructions | `AGENTS.md` |
| Additional instructions / output style | `.opencode/instructions/**`, referenced by `opencode.json.instructions` |
| Skills | `.opencode/skills/**/SKILL.md` (singular `skill/` also supported) |
| Custom primary agents and subagents | `.opencode/agents/**/*.md` (singular `agent/` also supported) |
| Commands | `.opencode/commands/**/*.md` (singular `command/` also supported) |
| Plugins and their hooks | `.opencode/plugins/*.{js,ts}` (singular `plugin/` also supported) |
| MCP servers | Native `mcp` field in `opencode.json`. Local programs under `.opencode/servers/`. |
| Behavioral settings | Native fields in `opencode.json` |

Resource paths in `instructions` are relative to the copied `.opencode/` root.
Local MCP command arguments that name candidate-owned files are relocated
from `./servers/x.py`, `servers/x.py`, or `.opencode/servers/x.py` to that copied
root. Bare executable names, flags and task-relative arguments that do not name
candidate files keep their native meaning. Executable source modes are retained.
Resource symlinks are refused, including dangling links.

The platform's model, endpoint, credential, transport, and step/output/context
limits remain explicit execution configuration. The resource JSON cannot replace
provider/model configuration, and agent/command frontmatter cannot set model,
variant or step budgets. Parsing agent/command YAML frontmatter requires
**PyYAML in the adapter's Python environment**. Its absence fails explicitly
before the native CLI starts; it does not skip validation or silently drop agents.

Plugins export a default object with `id` and `setup` and register hooks
explicitly. Register custom tools with the native plugin `ctx.tool.transform`
API. Commands use the native `session.command` API.

Pure local JavaScript resources need no package installation. Plugins that
require npm dependencies can supply both `.opencode/package.json` and
`.opencode/package-lock.json` to use a writable task-local dependency directory.
The adapter requires an npm v2/v3 lock with matching root dependencies and exact
locked versions and integrities. Prepare lifecycle scripts separately. Native
dependency installation still needs qualification on OpenCode v2.

The native qualification helper at `tests/fixtures/opencode_surfaces/qualify.py`
runs a synthetic task against a local deterministic model endpoint and MCP
server. It checks effects including native commands, plugin tool registration,
and subagent requests.
