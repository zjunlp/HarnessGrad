# Native Claude Code Task Harness

This adapter executes the installed official Claude Code native CLI through
`--print --output-format stream-json`. It does not implement an agent loop or
use a Python replacement for Claude Code. The initial supported binding is a
native Linux x86-64 or arm64 ELF executable. Native `2.1.201` was exercised with
local deterministic Anthropic Messages, MCP and LSP controls.

Prepare a copy before using it:

```sh
cp -a base_harness/claude-code /path/to/claude-harness
python3 tools/configure_claude_harness.py /path/to/claude-harness --claude /absolute/path/to/claude
harnessgrad run --harness-path /path/to/claude-harness ...
```

On Linux x86-64, `harnessgrad harness install claude-code` installs the official
`@anthropic-ai/claude-code-linux-x64` package from npm and prints the prepared
harness path. Omitting `--version` selects the latest verified release,
currently `2.1.337`. The installed native executable is a fixed runtime.

The binding checks executable contents and permissions, optional official npm
package metadata, the host version and a network-isolated native sandbox version
probe. It records the canonical executable and metadata as read-only runtime
bindings. A different executable, changed bytes/modes, manifest mismatch or
startup injection fails. No host login state or account credentials are copied.
The current external runtime identity is **diagnostic and non-cacheable**:
shared OS libraries and all environment/dependency closure have not been proven
for H0 reuse. Do not claim historical baseline reuse from this binding.

## Native editable resources

The following candidate-owned resources are copied into a private per-task
plugin directory, retaining their native formats:

- `CLAUDE.md`: explicitly appended to native system instructions.
- `skills/`, `commands/`, `agents/`, `hooks/`, `output-styles/`: native plugin
  discovery and execution. Native YAML parsing remains intact. A native model
  allowlist and forced subagent model selector keep role/command/skill model
  properties from selecting another experiment model.
- `.claude-plugin/plugin.json`: native plugin declaration.
- `.mcp.json`, `.lsp.json`, `servers/`, `tools/`: native MCP/LSP declarations and
  executable server resources. `${HARNESS_ROOT}` expands to the private plugin
  root before JSON loading; native plugin hooks may use `$CLAUDE_PLUGIN_ROOT`.
- `settings.json`: passed explicitly to the native CLI. Model selection,
  credential helpers and provider/auth environment overrides are refused.

The CLI uses an isolated `HOME` and `CLAUDE_CONFIG_DIR`, an empty automatic
settings-source list and explicit strict MCP configuration. Candidate hooks,
skills, LSP and plugins stay enabled; this is not native bare/safe mode. Task
model credentials and the Anthropic-compatible endpoint come exclusively from
`HG_AGENT_MODEL`, `HG_AGENT_API_KEY`, and `HG_AGENT_BASE_URL`. Task and Meta roles
therefore remain separately configurable. The endpoint must speak Anthropic
Messages: an OpenAI Chat Completions-only endpoint is not interchangeable.
Runtime configuration is explicit via `HG_AGENT_CLAUDE_TIMEOUT_S` and
`HG_AGENT_CLAUDE_MAX_TURNS` (defaults 780 seconds and 30 turns), with the platform
agent deadline taking precedence. Timeouts/deadlines must be finite and positive.
An explicit `HG_AGENT_MAX_OUTPUT_TOKENS` (or legacy `HG_AGENT_MAX_TOKENS`) maps to
native `CLAUDE_CODE_MAX_OUTPUT_TOKENS`; `HG_AGENT_MAX_THINKING_TOKENS` maps to
`MAX_THINKING_TOKENS`. Positive integer limits are recorded in the trace. Without
an explicit token ceiling, the selected native CLI retains its own default.
Candidate settings cannot override these experiment variables. No automatic
fallback model is configured.

Tasks with a public `cli_task` string pass it through as the native user input,
including native slash commands. Other tasks use their public goal, inputs and
submission metadata. A task-written `answer.txt` is retained. Native final result
text is used only if the task did not produce its own answer; declared file
submissions are checked for presence without altering the dataset's grader.

## Evidence and qualification

`trace.jsonl` retains complete native JSON events, selected runtime/resource
identities, model requests' tool identities, completed tool-result observations,
answer provenance and native result usage. Tool return codes remain null when
the event did not report one. Claude synthesizes absent provider cache counters
as zero in its final aggregate: canonical cache values and provider presence
therefore remain unknown, while raw native values and native field presence are
retained separately. A result without usage emits an explicit unknown record.
Child events retain `parent_tool_use_id`; child results cannot authorize a
parent answer or be counted again as parent usage. When delegation occurs,
canonical usage is unknown and the reported native aggregate is preserved
separately, because completeness of all child/retry requests is not established.
Extension startup failures cause task failure even if the CLI later emits a
success result. Timeout kills only the adapter-owned process group, including
its native hook/MCP/LSP descendants.

```sh
python3 tests/quality/test_claude_surfaces.py --seed /var/tmp/claude-candidate --marker HG_INITIAL
python3 tests/quality/test_claude_surfaces.py --candidate /var/tmp/claude-candidate --marker HG_INITIAL --receipt /var/tmp/claude-effects.json
```

The probe prepares a private execution copy, runs the full candidate adapter
with the official CLI and verifies native instruction and command content,
skill loading/invocation, actual custom subagent execution, native hooks and
settings, output style, plugin activation, MCP tool calls and LSP document
symbols. Local provider responses and usage are authored control fixtures, not
paid-model or benchmark evidence. Real Meta-generated edits use the same probe
with a new expected marker; adding a file alone is not accepted as effect.
This new adapter needs its own baseline for formal experiments.
