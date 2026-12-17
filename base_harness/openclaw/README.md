# OpenClaw harness

Harness adapter `0.7.0` has verified **OpenClaw 2026.12.13 (`f3484c0`)**,
**2026.12.12 (`7ee53db`)**,
**2026.12.10 (`0f68edc`)**, **2026.12.8 (`d62c572`)**, **2026.12.6 (`d2bdde9`)**,
**2026.12.4 (`ba32dcf`)**, **2026.12.1 (`6a27c35`)**, **2026.11.3 (`847611d`)**, and
**2026.11.2 (`b556fdf`)**. The checked-in
Harness is a portable adapter template. OpenClaw
and Node are external read-only dependencies. Each reviewed release selects an
adapter profile for its configuration and session format.

`agent.py --task task.json --workdir <dir>` runs the real installed CLI via
`node openclaw.mjs agent --json`, with a private task-local loopback Gateway
for delegation. The older profile uses `--local`; the newer profile uses its
private Gateway. It does not import the operator's Gateway or state. Each task has fresh HOME/XDG/config/auth/session directories
which are removed on exit. Gateway startup and child work count against the task deadline.

## Prepare a local installation

On Linux x86-64 with Bubblewrap and network access, install a dedicated copy
with the bundled HarnessGrad command. New installations use Node.js `26.15.0`
and npm `11.21.3`. Existing installations keep their recorded toolchain.

```sh
harnessgrad harness list --available
harnessgrad harness install openclaw
```

The installer defaults to the latest verified release in `harnessgrad harness list --available`,
currently `2026.12.13`. It reports the selected version on stderr. Use `--version`
to select an exact `YYYY.M.D` release. An unlisted release produces a warning
on stderr and is tried with the latest verified release's adapter profile.
The binding records the exact release and its unverified status. Its config
and session format must work with that profile for evaluation to succeed.

The command prints the prepared directory for `harnessgrad run --harness-path`.
Use `--install-root` or `HG_CONSOLE_HARNESS_INSTALL_ROOT` to choose a store outside the platform
checkout and `/tmp`. The default is `harnessgrad/base-harnesses` under the user
data directory. The installer retains the npm lockfile and rechecks the binding
when reusing an installation. It uses `npm ci --ignore-scripts` to install from
the lockfile. For currently verified and unverified releases, it then targets
the locked OpenClaw package directory with `npm rebuild` to run that package's lifecycle
scripts in the installation sandbox. Verified releases use a pinned package
digest. For other releases, npm checks the archive against the digest recorded
in the lockfile for the exact registry tarball.

When a release installed with schema 2 becomes verified, rerun the install command
in the same store. The installer checks that the previous package digest matches
the verified digest and validates the existing binding. It then installs and
publishes a new verified copy. The original copy keeps its identity and a copy
of its original installation receipt, so historical runs can still use that
path.

To bind an existing OpenClaw installation, copy and prepare the template:

```sh
cp -a base_harness/openclaw /path/to/openclaw-harness-copy
python3 tools/configure_openclaw_harness.py /path/to/openclaw-harness-copy
```

Preparation discovers `openclaw` and `node` on PATH once. To choose an installation:

```sh
python3 tools/configure_openclaw_harness.py /path/to/openclaw-harness-copy \
  --openclaw /path/to/openclaw --node /path/to/node
```

Preparation selects the version from the installed package's `package.json`.
Use `--version` to require a specific version. Preparation checks the CLI
output against the selected version and warns for unverified releases.

The corresponding optional settings are `HG_AGENT_OPENCLAW` and `HG_OPENCLAW_NODE`.
The tool reads the main checkout `.env`, a worktree `.env` if present, then the
process environment; explicit command-line choices take precedence. An invalid
explicit choice is an error. Preparation does not install or upgrade software.

The selected launcher must resolve to the package's own `openclaw.mjs`. Package-root
and launcher aliases are supported, and resolve to the real installation. Node is
bound as an exact executable file, including system Node; its bin directory or NVM
prefix is not mounted. The package gets its own directory binding. Preparation
recursively collects installed `dependencies`, installed `optionalDependencies`
and installed peers using each package's nearest ancestor `node_modules`. This
covers nested and hoisted npm layouts, scoped packages and npm aliases. Optional
declarations override required declarations of the same name; missing optional
packages/peers are allowed, while missing required dependencies fail preparation.
Each selected package's metadata is pinned, including nested versions already
covered by a parent package binding. Shared `node_modules` roots and unrelated
packages are not automatically mounted.

For nonstandard or undeclared dependencies, add explicit dedicated bindings:

```sh
python3 tools/configure_openclaw_harness.py /path/to/openclaw-harness-copy \
  --runtime /path/to/dedicated-dependency
```

The preparation-only setting `HG_OPENCLAW_RUNTIME_PATHS` accepts a JSON array of
path strings, for example `'["/path/to/dedicated-dependency"]'`. Repeatable
`--runtime` arguments replace that list. The real-CLI mock tests also accept
`HG_OPENCLAW_RUNTIME_PATHS`. Additional aliases select physical dependencies once.
Linked package targets can be collected automatically when their lookup links
are inside an existing binding. npm-link/pnpm layouts with lookup links outside
those bindings require an explicit directory containing the links and must pass
the native projection check. A launcher or `package.json` symlink escaping its
package is refused.

The tool checks package and CLI versions, and runs Node/OpenClaw version probes
in a network-isolated native sandbox. Verified releases also get a matching
host probe. The CLI version must match the selected package's metadata. If
`--version` is supplied, the package must also match that version. The probes
use fresh HOME/XDG/OpenClaw state directories and an environment without personal
settings or model credentials. Bubblewrap is required. The tool rejects hidden
`/tmp` installations, overlap with the platform or Harness copy, shared temporary
roots and broad HOME, system or configuration directory bindings before writing
the manifest.

One atomic `harness.json` replacement records both `runtime_paths` and the
adapter-owned `_openclaw_runtime` binding (schema 2), including the version, upstream
commit when known, and adapter profile. Tasks use the
recorded Node and launcher, verify file hashes, the npm dependency graph,
binding types and symlink targets, and report them in `trace.jsonl`.
Changing PATH does not select a new installation. An override must match the
prepared choice; an unprepared template, changed installation or inconsistent
record produces a preparation diagnostic. Prepare again to select another installation.

Preparation rejects legacy templates and schema 1 bindings before writing the
manifest. To install into a new store, pass `--install-root`. To reuse an
existing CLI, bind it to a fresh copy of the template using the preparation
command above.

With `harnessgrad run --harness-path`, the evaluation entrypoint checks the
supplied copy's prepared binding, including its version identity and file
hashes. It does not consult the installer's release list. A custom copy bound
to another version can pass runtime admission if its binding validates. Its
adapter must also support that version's configuration and session format for
the task to complete.

The verified releases share a profile that writes the keyed agent
configuration and reads transcript messages through `sessions export-trajectory`.
The export stays in the task's private OpenClaw state. The adapter translates
replies, completed tool calls and usage into the HarnessGrad trace format.

## Editable surface

The candidate contains the adapter (`agent.py`), its `openclaw_runtime.py` and
`task_gateway.py` helpers, the `harnessgrad-retain-subagents.mjs` Gateway plugin,
`harness.json`, `prompt.md`, `config.json` and mock fixture (`mock_model.py`).
Changes to these files affect the run.
OpenClaw's installed compiled package and Node executable are **external read-only
dependencies**, fixed by the prepared `harness.json`. The public template is
unconfigured; prepare a separate candidate and validate its installation and sandbox
on the target deployment before execution. The installed package is not copied into
checkpoints. This
adapter therefore does not expose the upstream agent loop as editable candidate
source.

`config.json` supplies tool policy and native behavior settings. The adapter
replaces the model/provider/credential/workspace/deadline fields with the
platform's `HG_AGENT_*` contract. Only one custom provider is configured, with
no fallback model. The template uses the native `full` tool profile, with no adapter allowlist;
browser, messaging, plugins, bundled skills and native delegation are not
disabled by the adapter. The task-local Gateway preserves candidate channel, browser
and service settings, along with plugin settings subject to the retention requirement
below. Availability depends on the installed release, task sandbox networking,
compatible browser and plugin dependencies, and explicitly provisioned task-local
channel credentials. Operator
state and credentials are not imported automatically. Enabling an external channel
may send task data outside the sandbox; provision only endpoints intended for the
experiment. OpenClaw's exec approvals are
off **inside the HarnessGrad task sandbox**, which is the filesystem boundary.
The manifest declares **files only**: Node/OpenClaw would need separate
provisioning in a container before declaring `exec` support.

Task configuration/model credentials come from `HG_AGENT_*`. Personal
`OPENCLAW_*`, `CLAWDBOT_*`, `PI_*`, `OPENAI_*`, `CODEX_*`, `NODE_OPTIONS` and
`NODE_PATH` settings and other model roles' credentials are excluded from the
CLI environment. Daily use can share the same program installation while each
HarnessGrad task gets its own configuration and state.

## Model-free validation

After preparing a separate candidate, run its smoke check with a mock backend.
`base_harness/openclaw` is a template and refuses execution until configured.
From the repository root:

```bash
HG_AGENT_BACKEND=mock python3 tools/validate_harness.py /path/to/openclaw-harness-copy --smoke
pytest -q tests/quality/test_openclaw_runtime_paths.py tests/quality/test_openclaw_harness.py --basetemp=/tmp/hg-openclaw-tests
```

The mock runs the native CLI and native `exec` tool against an ephemeral loopback
SSE server. It executes `printf 'OPENCLAW_MOCK\n' > answer.txt`, then finishes.
It does not call a model endpoint and its output is deliberately not a task
solution. The trace identifies the backend as `mock`.

The two real-CLI mock checks target the latest verified OpenClaw release, the
same version the installer selects by default. They find the CLI on PATH or use
`HG_AGENT_OPENCLAW` with `HG_OPENCLAW_NODE` to select the runtime. They skip if
the CLI is unavailable. The separate runtime tests use synthetic packages with real Node and
bubblewrap to exercise relocation, identity refusal, isolation, answer and trace
behavior. They make no model calls and require Node >=22.12.0 and bubblewrap for
the native controls.

## Runtime and record limits

The prepared identity covers Node, all selected packages' metadata, the launcher and additional
file bindings, plus binding and package-symlink destinations. It does **not** cover
every transitive file in directory bindings. A successful version probe establishes
startup for that installation, not model-backed task quality. Preparation imports
the trusted shipped helper; candidate Python code runs only in the task sandbox.

The platform also validates prepared bindings, recorded files and the npm graph
before evaluating a task set or starting a task, using its own trusted helper.
Changed recorded files are refused before any measurement-cache lookup. Because
the prepared identity does not cover every dependency byte, prepared OpenClaw measurements
neither read nor populate the scoring cache: each evaluation takes a fresh
measurement. A compact verified installation digest is retained in the runtime
receipt, including when execution uses cooperative workers.

The per-task deadline uses the smaller of `HG_AGENT_OPENCLAW_TIMEOUT_S` (default
300 seconds) and the platform's `HG_AGENT_DEADLINE_S`, with a stop margin. Native
shells have that timeout too. `HG_AGENT_TIMEOUT_S` is a per-model-request setting
and is not treated as the task's total deadline. The native CLI currently has no
adapter-enforced count of model turns; task timeout and output/context limits
are the bounds this adapter supplies.

Trace translation uses OpenClaw's native session JSONL, retaining assistant turns,
executed tool arguments, tool output/exit codes, completion and token usage. A
requested tool without a result is recorded as pending, not as an executed action.
The CLI can replace missing provider usage with zeros; real all-zero usage is
therefore conservatively recorded as unknown. Partial missing per-turn usage also
stays unknown. Mock zero usage is explicit and remains zero. Task artifacts take
precedence over final text, and a missing declared file is an adapter failure.

No real-model benchmark quality or container support is claimed by these checks.

Enabling these capabilities changes the harness baseline and may add background
network activity or resource usage.

Native child sessions are retained in the trace separately from the parent answer.
The shared profile reads child runs stored inside the
SQLite registry's `parentCompletion` wrapper. It waits for terminal execution,
cleanup bookkeeping and any pending or dispatching requester continuation.
A run with `delivery.status = "not_required"` needs no completion notification.
The task-local Gateway loads the `harnessgrad-retain-subagents` plugin. Its
tool-call hook runs `sessions_spawn` requests for `cleanup: "delete"` with
`cleanup: "keep"`. This retains the registry records and child sessions until
the adapter collects them. The adapter removes its private state at the end of
the task.

The `entries` profile requires this plugin for every run. The adapter registers
it automatically and rejects `config.json` before starting the Gateway if
`plugins.enabled` is `false`, `plugins.deny` contains the plugin ID, or
`plugins.entries.harnessgrad-retain-subagents.enabled` is `false`. Remove the
conflicting setting to run this profile.

Usage is combined only when the session tree and its usage are available and
complete. The `openclaw_delegation` trace record reports execution status and
trace completeness separately. After delegation settles, the adapter refreshes
the parent session first and uses the remaining task time to export child
sessions. An incomplete session export leaves total usage unknown and the
parent can still submit its result. If the parent session refresh fails, the
adapter requires valid declared files or a new nonempty `answer.txt`.
A child or requester continuation still pending at
the task deadline causes a timeout. If completion cannot be verified, the adapter
reports that uncertainty separately. SIGTERM and SIGINT end the task with an
error, including during session export. Delegation may increase model calls,
time and cost.
These adapter changes require a fresh baseline measurement.

## Native candidate resources

The adapter stages candidate-owned resources into each task's private OpenClaw
state and lets the installed native Gateway load them. These resources are
versioned with the candidate; the external OpenClaw package remains fixed.

| Candidate resource | Native execution path |
| --- | --- |
| `AGENTS.md`, `SOUL.md`, `TOOLS.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`, `MEMORY.md` | Native workspace bootstrap files. The keyed-agent adapter separates the staged bootstrap workspace from the task/tool `cwd`. |
| `workspace/**` | Additional native workspace files; bootstrap files can be placed here instead of at candidate root. Duplicate bootstrap declarations fail. |
| `skills/**` | Native `skills.load.extraDirs` discovery; `SKILL.md` frontmatter supports native skill and user-invocable command behavior. |
| `hooks/**` | Native managed-hook directory; `config.json` selects hooks through `hooks.internal.entries`. Hook code and `HOOK.md` use the installed release's native contract. |
| `plugins/**` | Native `plugins.load.paths`; plugin manifests, code, plugin tools, commands, hooks and compatible bundles are handled by OpenClaw. Enable named entries in `config.json` as required by that release. |
| `servers/**` | Candidate-owned scripts referenced from native `mcp.servers` definitions in `config.json`. Relative script arguments and extension working directories are resolved to the staged candidate copy. |
| `config.json` | Native tools, skills, hooks, plugins, MCP and agent settings. Keyed `agents.entries` subagent definitions are retained. The adapter fixes provider, model, task workspace/cwd and deadline fields used for execution. |

The native current release also documents compatible Claude/Codex/Agent plugin
bundles, including command roots and some LSP configuration. This adapter does
not implement a second LSP engine or promise that every bundle format works in
every OpenClaw version. Use an actual-effect control for the selected release
and feature. An unrecognized setting is not considered a working extension.

All copied extension files must be owned regular files; candidate symlinks are
refused. Explicit plugin/skill/hook search paths must name resources inside the
candidate. Task-scoped state, credentials and native session data remain outside
candidate resources. The trace's `openclaw_surfaces` record identifies staged
files by SHA-256. A trace inventory proves which resources were staged; the
native model request, executed hook/tool side effects and native session trace
are needed to prove that a resource affected execution.

For the older list-agent compatibility profile, bootstrap files are placed in
the task workspace only when no task file would be overwritten. The current
keyed-agent profile has a separate `cwd` and does not require that projection.
Changing adapter/resource loading requires a fresh baseline rather than reusing
scores from earlier adapter versions.

Enabled Claude-compatible bundle directory-form skills are also published as
owned copies in the task-local native skill collection. Their original candidate
paths remain in `openclaw_surfaces.bundle_skill_projection`; the copies avoid a
process-global generated plugin-skill symlink cache and survive candidate
relocation. Native OpenClaw still parses and invokes each `SKILL.md`. In the
installed 2026.11.3 control, flat command/agent/output-style Markdown alone was
not discovered despite its presence in plugin metadata; the passing control uses
`commands/<name>/SKILL.md`, `agents/<name>/SKILL.md`, and
`output-styles/<name>/SKILL.md`. These are native skill content mappings, not
Claude Code's separate system-prompt or subagent implementations. Native actual
subagents are configured independently through `agents.entries` and their
candidate-owned `workspace` paths.

`tests/quality/test_openclaw_surfaces.py --candidate <prepared-copy> --output
<new-evidence-directory> --seed --bundle` installs synthetic resource controls
and executes the official native CLI against local provider/MCP/LSP stubs.
Omit `--seed` when verifying a Meta-edited or promoted candidate, and set
`--prefix` to the payload marker expected from that candidate. The receipt
checks actual provider context, native skill-file reads, managed and typed hook
execution, plugin and MCP results, per-agent child instructions, native plugin
configuration consumption, tool policy, and LSP hover results. The optional
`--direct-runtime` scope is a separate native-loader control and does not claim
prepared platform runtime admission. Neither control is a benchmark score or a
real Task Model evaluation. Real Meta edits and their costs are separate records.

For slow native boot, `HG_AGENT_OPENCLAW_GATEWAY_STARTUP_S` explicitly selects the
Gateway startup allowance (default 45 seconds), bounded by the task deadline.
The current keyed-agent profile waits for native `/readyz`, including plugin and
agent-database admission. A listening TCP port alone is insufficient. Diagnostic
Gateway log tails and failed native stdout/stderr are retained in `trace.jsonl`
with the adapter's credential redaction.
