# DeepSeek Harness installation

On Linux x86-64, this command installs the verified npm release and binds it to
an experiment Harness copy.

```sh
HARNESS_DIR=$(harnessgrad harness install deepseek-harness)
harnessgrad run --harness-path "$HARNESS_DIR" ...
```

Omit `--version` to select the latest verified release, currently the
`0.3.0-rc.5` prerelease. The installer prints its selection on stderr. Explicit
versions outside the verified list emit a warning and go through the same
installation and sandbox probes.

New installations use Node.js `26.15.0` and npm `11.21.3` in the experiment store.
Existing installations keep their recorded toolchain.
Use `--install-root` to choose a store. It locks and installs `@deepseek-ai/dsh`
with npm lifecycle scripts disabled, checks the CLI version, and boots the
headless profile in a sandbox with network disabled. The prepared copy binds
the installed npm tree and exact Node. The npm release resolves its plugins
from that tree and uses a task-local DSH home. The bound Node also decodes
compressed session logs. In this release the Bash session event omits the exit
code, so the trace records `returncode: null` for that event.

## Preparing a source checkout

The shipped manifest contains no host installation paths. Prepare the Harness
copy that will be measured with an existing, built DSH checkout and an isolated
Node installation compatible with the task images:

```sh
python3 tools/configure_dsh_harness.py /path/to/harness-copy \
  --dsh-root /path/to/deepseek-harness --node /path/to/node-prefix/bin/node
```

Preparation validates `apps/cli/lib/bin.js`, Node, and every package target in
`dsh_farm.tsv`, then records the canonical installation, exact Node executable and Node prefix in
`harness.json.runtime_paths` and an exact `_dsh_runtime` record. That record binds
source and Node contents, modes, link targets and the plugin farm declaration.
The platform binds those directories read-only in
both native and container sandboxes. The exact executable binding keeps symlinked or
nonstandard Node names from falling back to another binary on PATH. Preparation changes the manifest and its
candidate identity; perform it before creating an experiment record. It does not
install dependencies or prove that the CLI can boot a profile.

Both runtime installations must be outside `/tmp` and the platform checkout, and
must not contain the platform. Native sandboxes hide those trees. System locations
such as `/usr/bin/node` and `/usr/local/bin/node` are refused: binding their inferred
prefix would replace the task image's own Python, libraries and tools. Use dedicated
directories outside system trees, for example under `~/.local/opt/` or `/opt/node/`.
The check follows symlinks and rejects unsupported paths before changing the manifest.
If `--node` is omitted, the `node` found on `PATH` must satisfy the same requirements.
Use a complete Node distribution with its dependencies; copying a system executable
alone does not establish compatibility with a container's libraries. These restrictions
apply to this task Harness preparation tool; the DSH improver has a separate runtime
binding contract.

The farm stores package names and targets relative to the selected DSH root.
Each task gets real writable profile directories and links into that installation.
Missing dependencies, targets escaping the checkout, or an existing farm from a
different installation cause an error rather than reusing another installation.

For prepared copies, `HG_AGENT_DSH`, `HG_AGENT_NODE`, `HG_AGENT_DSH_ROOT` and
`HG_AGENT_DSH_COMMAND` must resolve to the recorded command. A different CLI,
Node, source file or link target requires preparation again. Add dedicated
dependencies outside those installations with repeatable `--runtime` options.

Unprepared diagnostic copies retain the argv-style `HG_AGENT_DSH_COMMAND`
wrapper route for invocation and configuration inspection. Its executable is fixed to an absolute path while
preserving symlinks, so `venv/bin/python` keeps that virtual environment's packages.
A direct `NODE bin.js` override uses that exact Node
for loader diagnostics, even if the prepared manifest names another interpreter.
An opaque wrapper owns its interpreter; Node-specific diagnostics are skipped.
Supplying a DSH CLI/root explicitly still enables the adapter's validated plugin
farm; without one, the wrapper owns profile setup as well. Wrapper dependencies must be declared in `runtime_paths`
when they live outside the sandbox's normal system directories.
For a Python wrapper, this includes the venv and any base interpreter installation
not already provided by the sandbox.

The selected argv is shared by task execution and configuration inspection. The
source loader probe and plugin farm use that same selected installation. A scratch HOME
is still required; the existing operator-home refusal and model patch remain in
effect.

Prepared copies reject nonempty `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`,
`LD_AUDIT` and `LD_LIBRARY_PATH`; CLI children remove all five. Linux ELF Node
installations with complete declared contents can authorize score reuse after
fresh admission. Script/unknown interpreters, unprepared diagnostics and old
records without a cacheability declaration require fresh measurements.

The same identity is checked before task-cache, whole-point and H0 reuse, and
before restoring completed progress or checkpoints. Existing historical records
remain readable; prepare a new Harness copy and run ID when evidence is missing.
This binds declared application dependencies, not a hermetic host OS or shell.

The task defines its own deliverable; the adapter does not require every task to
modify a file. Native delegation depends on the installed CLI and its configuration.
When a child session is detected but complete child usage is unavailable, the trace
retains observed parent usage and marks the total unknown. Use a fresh baseline
after this adapter change.

## Candidate extension resources

The adapter stages the selected candidate's extensions into the task's private
`DSH_HOME`, then starts the original native `headless` profile. The installation
remains a separate read-only runtime. `AGENTS.md` is loaded by the native global
instruction provider; `skills/<name>/SKILL.md` (or native flat Markdown skills)
are discovered from `DSH_HOME/skills`. The candidate's `cordis.patch.yml` is the
native profile patch. Native bundle configuration and the final platform model
patch follow DSH's own composition order.

Candidate `plugins/`, `hooks/`, `servers/`, `agents/`, `commands/`, `prompts/` and
`output-styles/` are copied under `DSH_HOME/profiles/headless/`. These are resource
locations, not automatic compatibility emulation. Register a JS/MJS plugin from
`cordis.patch.yml` with `name: ./plugins/example.mjs`; it can register a tool,
system-prompt section, command or native service. A style Markdown file or a
subagent description must be consumed by that registration to have an effect.

The default npm installation includes the MCP client. The Claude Code hooks
and LSP controls below require a separate source checkout prepared with their
plugins. The npm installation does not include those plugins.

For hooks, insert the installed `@deepseek-ai/dsh-hooks-claude-code` or
`@deepseek-ai/dsh-hooks-codex` plugin and configure its native fields. For example,
Claude-format command hooks use `configPath: !!js
dshHomePath('profiles/headless/hooks/hooks.json')` and may use `pluginRoot: !!js
dshHomePath('profiles/headless')`. Unsupported hook types remain unsupported.
MCP services use native `@deepseek-ai/dsh-mcp-client` entries, one per server;
LSP services use native `@deepseek-ai/dsh-lsp-stdio` and the installed LSP seam.
Their executables and dependencies must be prepared and visible in the task
sandbox. The adapter does not install arbitrary dependencies or infer a service
from an unregistered file.

`settings.json` supplies native namespace settings as JSON (also valid YAML),
staged as `DSH_HOME/settings.yaml`. Connection/model and credential namespaces
are reserved by the experiment. Other supported native settings remain available.
Optional `profile.json` is the native profile package manifest staged as
`profiles/headless/package.json`; it may declare already prepared bundles and dependencies. Task execution does
not invoke a package manager; unavailable modules fail native loading. Native startup failures are failures, not successful
surface verification. Headless reads the profile at startup; the next invocation
loads the next candidate, while an in-flight call keeps its original composition.

`trace.jsonl` records a `candidate_surfaces` receipt containing relative source
paths, destination paths, executable flags, and hashes. It is evidence of the
selected resource bytes, not proof that each registration was exercised. The
native effect control below observes the actual provider request, calls a
candidate tool and skill, runs a native hook, and checks its resulting files:

```sh
HG_TEST_DSH_ROOT=/path/to/prepared/source-checkout \
HG_TEST_DSH_NODE=/path/to/compatible/node \
python -m pytest -q tests/quality/test_dsh_surfaces.py -k native_candidate
```

This control uses a local OpenAI-compatible stub and no real model API. Set
`HG_TEST_DSH_CANDIDATE=/path/to/candidate` to test an existing candidate that
implements the fixture's documented proof protocol, rather than generate the
fixture in the test. The concrete protocol is in that test: instruction and style
request markers, the `surface_proof` tool, the `surface-proof` skill, and a
SessionStart hook with independently checked side effects. Additional services
must have their own native effect controls; merely copying files or dumping the
profile does not qualify them.

The final model patch pins the ordinary global agent model and its provider.
This does not constrain arbitrary JavaScript plugins, independent subagent
provider connections, or tool code that creates a separate HTTP client. A formal
experiment requiring one model route must enforce that boundary outside the
candidate and account for child calls. The surface fixture asserts the model on
every request received by its local provider; it does not establish a security
boundary for all plugin-created routes or qualify native delegation.

The current source-layout farm contains 280 package registrations: the historical
277 plus the native LSP seam, stdio provider and model-facing LSP tool. A source
runtime prepared for this template must include those installed packages. Npm
releases use their own installed dependency closure; a missing extension package
is a capability/version failure and must not be reported as a successful load.

For the combined native qualification, generate a baseline candidate with
`python tests/quality/test_dsh_surfaces.py --seed CANDIDATE --marker HG_INITIAL`.
After a real Meta edit changes the marker to `HG_EDITED` throughout the candidate
resources, verify with `--candidate CANDIDATE --marker HG_EDITED --receipt RECEIPT`
and explicit `--runtime-root` / `--node` paths. This checks nine effects, including
actual native command execution, a child with the candidate persona, profile
configuration, and settings. The command records whether it used a prepared
runtime or only an explicit diagnostic adapter binding. Native MCP/LSP controls
live in `tests/quality/test_dsh_native_services.py` and exercise stdio servers.
A passing local fixture is distinct from a paid Meta-edit receipt and from
formal benchmark admission.

To qualify the actual prepared source binding through HarnessGrad's production
native sandbox, first prepare the candidate with `tools/configure_dsh_harness.py`,
then add `--sandbox` to the basic candidate control. This mode requires a genuine
`_dsh_runtime` inventory receipt, binds the selected source/runtime read-only,
hides the platform checkout, and writes effects only through the task workspace.
A source runtime may require a substantial first inventory scan; every bound
file and link is checked rather than synthesizing a preparation receipt.
