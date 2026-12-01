# OpenCode Harness

The adapter runs the released OpenCode CLI from a prepared Harness copy.
On Linux x86-64 with Bubblewrap, install the verified npm releases with:

```sh
harnessgrad harness install opencode --version 1.19.5
HARNESS_DIR=$(harnessgrad harness install opencode)
```

Use the printed directory with `harnessgrad run --harness-path`. Omitting
`--version` selects the latest verified release, currently `2.4.1`.
`--install-root` selects the dedicated store, which defaults to
`harnessgrad/base-harnesses` under the user data directory.

The installer uses Node.js 24.22.2 and npm 11.19.1 to install the exact native
package. It checks the npm archive digest and retains the lockfile.
`1.19.5` uses `opencode-linux-x64`. The verified 2.x releases use
`@opencode/cli-linux-x64`.
Tasks invoke the native executable directly. The prepared manifest records
the executable and its package metadata as read-only bindings, together with
their hashes and modes. Preparation checks the version in a network-isolated
sandbox. Explicit unverified v1 or v2 releases are attempted with a warning.

To bind an existing npm native installation, copy the Harness and run
`python3 tools/configure_opencode_harness.py "$HARNESS_DIR" --opencode "$OPENCODE_BIN"`.
`OPENCODE_BIN` points to the Linux x86-64 ELF executable at `bin/opencode` inside
its native npm package, with `package.json` at the package root. Prepare a fresh
copy for a different installation to keep the original binding available for
earlier experiments.

Both release series use `run --format json` for tool events. The adapter uses
each series' provider configuration and session export to record the final
answer and usage. It keeps OpenCode's configuration and state local to the
task and passes the task's model endpoint and credential. Set
`HG_AGENT_OPENCODE_WIRE` to `responses` for a Responses endpoint. The default
transport is Chat Completions (`chat`). The platform records the effective
transport in the measurement's runtime identity. Cache reuse, H0 reuse, and
resume require a matching transport. If the recorded runtime identity omits
the transport, start a new run and measure again.

To resume an experiment with a schema 2 OpenCode source binding, use the
original platform revision and source binding. Start a new run when moving
that experiment to an npm release.

The task prompt does not prohibit native subagents. Parent and child sessions are
recorded separately; child text cannot replace the parent answer. For 2.x, token
usage is combined only when the complete session tree is available. The 1.x CLI
can omit auxiliary requests from exports, so delegated total usage is marked
unknown even when partial usage is available. Delegation can increase time and
cost. Use a fresh baseline after this adapter change.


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
| Custom native v1 tools | `.opencode/tools/*.{js,ts}` (singular `tool/` also supported) |
| MCP and LSP declarations | Native `mcp` / `lsp` fields in `opencode.json`; local programs under `.opencode/servers/` |
| Behavioral settings | Native fields in `opencode.json` |

Resource paths in `instructions` are relative to the copied `.opencode/` root.
Local MCP/LSP command arguments that name candidate-owned files are relocated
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

OpenCode 1.19.5 and 2.4.1 have different native plugin APIs. In v1, plugins export
plugin functions and may return native hook objects; in v2, plugins export a
default object with `id` and `setup`, and register hooks explicitly. V2 custom
tools use the native plugin `ctx.tool.transform` API; the old standalone `tools/`
module directory is rejected for v2. Commands are executable through v1
`run --command`, and through the v2 native `session.command` API. A JSON or file
being copied is not a successful qualification: it must affect native behavior.

**LSP is qualified on native 1.19.5 only.** The 2.4.1 control accepted the LSP
configuration but did not start the configured server during native file writes;
its API/tool catalog also exposed no LSP diagnostics operation. Prepared 2.4.1
candidates therefore refuse an active `lsp` resource declaration with an explicit
qualification diagnostic. This is a documented version boundary, not a claim that
all future OpenCode v2 versions lack LSP.

Pure local JavaScript resources need no package installation. Their copied config
root is read-only after staging, avoiding a native v1 startup-time attempt to
install `@opencode-ai/plugin` into every fresh task. Plugins that require npm
dependencies may instead supply **both** `.opencode/package.json` and
`.opencode/package-lock.json`. The adapter requires an npm v2/v3 lock with matching
root dependencies and locked package versions/integrities; v1 must explicitly pin
`@opencode-ai/plugin`. This selects native task-local dependency-install mode and
can incur download/install overhead. Lifecycle scripts must be prepared separately.
A separate native 1.19.5 control at
`tests/fixtures/opencode_surfaces/qualify_dependencies.py` qualified an actual
locked `@opencode-ai/plugin@1.19.5` import, including its 32-package dependency
graph. The native adapter installed the exact lock in its task-local writable
config, executed the imported SDK's custom tool, and recorded the resolved
package/entry hashes and version. Source and native package/lock hashes matched.
That control used 16.5 s for registry lock preparation and 12.7 s for native
execution including dependency installation and three local stub model requests;
these are observed one-control times, not general throughput estimates. Arbitrary
dependency-heavy plugins and v2 dependency installation still need their own
qualification before an experiment.

A native qualification helper is provided at
`tests/fixtures/opencode_surfaces/qualify.py`. It runs a synthetic task against a
local deterministic model endpoint and local MCP/LSP programs. The v1 control
checks instructions, output style, skill execution, command expansion, custom
primary agent selection, nested subagent model requests, plugin hooks, custom tool
execution, MCP calls, LSP diagnostics, and settings. The v2 control checks the
corresponding supported paths, including its native command API and plugin tool
registration, and explicitly lists LSP as unqualified. These controls make no
paid model calls and do not establish benchmark scores.
