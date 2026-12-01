# Editable Harness resources

HarnessGrad versions the complete candidate source tree. An RSI method can edit
candidate-owned behavior files and add modules or native extensions. The prepared
`harness.json` remains the execution contract. Runtime dependencies, credentials,
task state and scoring services remain outside the editable source artifact.

## Native extensions

Frontier CLI adapters load candidate resources through their upstream extension
interfaces. Each adapter documents its actual candidate layout in its own README:

- [DeepSeek Harness](../base_harness/deepseek-harness/README.md)
- [Codex](../base_harness/codex/README.md)
- [OpenCode](../base_harness/opencode/README.md)
- [OpenClaw](../base_harness/openclaw/README.md)
- [Claude Code](../base_harness/claude-code/README.md)

Instructions, skills, commands, agent definitions, hooks, tool-server declarations,
plugin declarations and behavior settings are resource categories. Their paths and
availability depend on the pinned upstream Harness version and execution mode.
For example, Claude-style file names do not establish that DSH or Codex loads the
same resources. An unsupported upstream feature must be reported as unsupported.

Adapters stage these files into private task-local native configuration, preserving
the selected candidate's bytes and relative dependencies. The task working
directory stays separate from the candidate's extension source. Model connections
and platform execution limits come from the role's prepared configuration.

A resource belongs to the candidate only when it is included in source snapshots,
candidate diffs, and the next invocation's loading path. Merely declaring a path in
`surface.json` or `components` does not activate that resource.

## Python source

[Loop](../base_harness/loop/README.md) executes behavior source from its candidate
tree. Its editable scope includes the complete source, rather than a single loop
function. New modules must be reached by the executed entry point or an actual
dynamic loading path. Python Harness adapters reuse prepared locked third-party
environments rather than installing dependencies per task.

The [mini-SWE-agent adapter](../base_harness/miniswe/README.md) documents how its
candidate-owned upstream Python source is selected. Editing a launcher around an
unchanged installed agent must not be described as editing that agent's core.

## Attribution

The manifest's `components` map describes which behavior components an edit
touches; it is not an edit permission list. Literal paths retain their existing
meaning. Patterns can describe future native extension files:

```json
{
  "context": ["AGENTS.md", "skills/**"],
  "tools": ["plugins/*.mjs"],
  "control": ["runtime/**"]
}
```

`*`, `?` and character classes match within one directory segment. A whole `**`
segment matches zero or more segments. Attribution uses changed paths directly,
including newly created and deleted files; it does not depend on scanning the
current filesystem. Unmapped edits remain recorded as unattributed. A path cannot
be both attributed and explicitly unattributed.

Static Python import analysis cannot establish whether a native plugin, hook,
configuration file or dynamically loaded module executes. Its diagnostics are
limited to static reachability and must not replace native effect evidence.

## Qualification evidence

An extension is qualified only after the installed native Harness loads the edited
candidate and produces the expected observable effect. A complete qualification
record names:

1. The upstream Harness version, runtime identity and adapter source.
2. The parent and candidate source hashes and exact change set.
3. The actual editing CLI/model identity, transcript and observed usage.
4. The baseline and candidate execution receipts, including invoked tools or
   hooks, effective instructions/configuration, and extension file hashes.
5. Any unsupported capabilities, skipped tests, unknown usage and failed attempts.

A deterministic local model server can verify native instruction assembly,
tool registration and tool execution without testing task quality. Such a result
must be labelled as a native integration control using a local provider fixture.
When a real DeepSeek Meta-agent edits the candidate, that editing call is reported
separately from the task-side provider fixture. Fixture success does not establish
benchmark performance or complete provider compatibility.

Adapter or source-loading changes apply to newly prepared experiments. Existing
frozen runs retain their own candidates, runtime identities, evidence and costs;
they require their original platform for replay. A new preparation must measure
its own baseline before comparing candidate quality.
