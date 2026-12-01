# Harness plugin library

A plugin is a versioned package of components. The library ships
`unit-check@1.0.0` with a Skill and `delivery-check@1.0.0` with a tool, a final
answer hook and a browser workbench. To list packages or inspect one against a
particular Harness, use:

```sh
harnessgrad customize plugins list
harnessgrad customize plugins list --library /path/to/plugin-library
harnessgrad customize plugins show delivery-check@1.0.0 --harness base_harness/codex
```

## Package a plugin

Put a `plugin.json` manifest beside the files it references. The package can
contain any combination of the component kinds listed below. Paths are relative
to the package root. Each component has a name, a kind and a format. The format
may be omitted when using that kind's default.

```json
{
  "schema": "harnessgrad.plugin.v1",
  "name": "delivery-check",
  "description": "Check expected deliverables and record delivery state.",
  "components": [
    {"kind": "tool", "name": "check_delivery", "path": "runtime/check.py", "schema": "runtime/check.json"},
    {"kind": "hook", "name": "trace_delivery", "path": "runtime/trace.py", "events": ["before_final"]},
    {"kind": "workbench", "name": "delivery-check", "path": "workbench"}
  ]
}
```

| Kind | Format | Fields and execution |
| --- | --- | --- |
| `skill` | `agent-skills` | `path` points to a directory containing `SKILL.md` with the same name. Its supporting files are copied with it. |
| `tool` | `miniagent-python` | `path` names a Python module providing `async call(args, ctx)`. `schema` names its function description with the tool name, description and JSON Schema parameters. The tool executes inside the task runtime. |
| `hook` | `miniagent-python` | `path` names a Python module. `events` lists its async MiniAgent middleware functions, chosen from `before_llm`, `after_llm`, `before_tool`, `after_tool` and `before_final`. The runtime invokes each handler with the native middleware arguments. |
| `mcp` | `mcp` | `config` names a stdio `command` on PATH with optional `args` and `env_vars`, or an HTTP(S) `url` with optional `bearer_token_env_var` and `env_http_headers`. For bundled stdio servers, `path` names a file passed to the command before its other arguments. The tool service uses the target's native MCP client. |
| `workbench` | `static-html` | `path` names an HTML/CSS/JavaScript directory. `entrypoint` defaults to `index.html`. The CLI serves the directory on its own loopback port for interactive use. |

Use `requirements.external_knowledge` and `requirements.network` to declare
resources needed by package code. The importer marks HTTP MCP endpoints as
network-dependent. Write MCP credentials as environment variable names. Supply
their values in the authorized actor environment.

## Import a package

The importer accepts a native manifest package, an individual Agent Skills
directory containing `SKILL.md`, or a ZIP containing either layout. It also reads
a selected directory from a local Git checkout at a full commit hash. The same
importer converts Skill and MCP declarations from Codex and Claude Code plugin
packages. Foreign commands, agents, hooks and connector declarations require an
explicit native package mapping where the target supports the intended behavior.

```sh
harnessgrad customize plugins import /path/to/package.zip --library /path/to/plugin-library
harnessgrad customize plugins import /path/to/local-repository \
  --commit FULL_COMMIT_HASH --subdir plugins/example --library /path/to/plugin-library
```

Use the printed `ref` to select the imported package. Its digest binds files,
executable bits and declared resource requirements. The import records the
source and reads the bytes without executing package code. Imports are limited
to 128 files and 2 MiB of unpacked data. Review files that will execute as part
of the Harness before you select the package. A standalone Skill can declare
requirements at import through `--requires-external-knowledge` or
`--requires-network`.

## Declare what a Harness loads

In `harness.json`, a Harness declares its implemented component formats. For a
Harness that discovers Agent Skills under its own configuration directory, use:

```json
"plugin_capabilities": {
  "skill": {"format": "agent-skills", "directory": "agent-config/skills"}
}
```

The directory is relative to the Harness root. The installer uses the declared
kind, format and directory. The target's runtime must actually implement that
loading contract. Codex, Claude Code, DeepSeek Harness, OpenCode and OpenClaw
use their native Skill directories and support static workbenches. Codex also
registers packaged MCP servers alongside its native configuration. Python
tools and middleware hooks require a custom Harness that implements the
`miniagent-python` format. The `delivery-check` package requires both of
those capabilities. Formats besides Skills consume the component entries in
`harnessgrad-plugins.json`. Runtime assets are under `plugins/<package>/`.

Installation requires support for every component. `list --harness` and
`show --harness` report missing capabilities. File and registration conflicts
are checked before publishing the new copy.

## Install, replace or remove packages

All changes produce a fresh Harness directory. `--plugin` can be repeated.
Pass `--library` when looking up an imported reference. Upgrades and removals
check installed file digests so candidate edits cannot be overwritten silently.

```sh
harnessgrad customize plugins install --harness base_harness/codex \
  --plugin unit-check@1.0.0 --output /path/to/new-harness
harnessgrad customize plugins installed --harness /path/to/new-harness
harnessgrad customize plugins uninstall --harness /path/to/new-harness \
  --plugin unit-check --output /path/to/next-harness
harnessgrad customize plugins upgrade --harness /path/to/new-harness \
  --plugin NEW_PINNED_REFERENCE --library /path/to/plugin-library --output /path/to/upgraded
```

List installed workbenches by omitting `--name`. To run one, pass its name and
open the loopback URL printed by the command. The example uses a custom Harness that has the delivery package installed. Only files within that workbench's
directory are served.

```sh
harnessgrad customize plugins workbench --harness /path/to/custom-harness-with-delivery-check --name delivery-check
```

## Preinstall in domain customization

Add optional `plugins` settings to the [workflow configuration](domain-customization.md).
Relative library paths resolve from the task configuration file.

```json
"plugins": {
  "install": ["unit-check@1.0.0"],
  "available": ["delivery-check@1.0.0"],
  "library": "plugin-library"
}
```

`install` selects packages for the baseline. `available` gives Improve the pinned
packages it can propose adding or upgrading, and authorizes removal of installed
packages with matching names and file receipts. Each proposal is checked against
the current Harness capabilities and the evaluation protocol. It produces a
candidate for normal validation and acceptance. Packages declaring network use
require `protocol.network` to be `internet` and external knowledge to be allowed.

The files and installation records enter the Harness snapshot. Evaluation
loads from the snapshot. The library is consulted when resolving a new package,
so keep available packages in the selected library until they are installed or
excluded from the run.
