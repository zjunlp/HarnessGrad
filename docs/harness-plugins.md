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

Listing reads the bundled index and lightweight entries in the local library's
`.catalog/` directory. Imports write these entries alongside the package record.
An older library can rebuild missing entries when listed. `show` and installation
still load the package itself.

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
  --commit FULL_COMMIT_HASH --subdir plugins/example \
  --publisher k-dense --library /path/to/plugin-library
```

Use `--publisher` to keep packages from different publishers in distinct
namespaces. A qualified reference has the form
`publisher/name@<version-or-content-digest>`. A local import uses the package's
content digest, for example `k-dense/example@<content-digest>`. The package keeps
its upstream name. Imports without a publisher and existing references such as
`unit-check@1.0.0` retain the `name@<version-or-content-digest>` form.

Use the printed `ref` to select the package. Its digest binds files, executable
bits and declared resource requirements. The import records the source and
reads the bytes without executing package code. Imports are limited to 128 files
and 2 MiB of unpacked data. Review files that will execute as part of the Harness
before you select the package. A standalone Skill can declare requirements at
import through `--requires-external-knowledge` or `--requires-network`.

## Declare what a Harness loads

In `harness.json`, a Harness declares its implemented component formats. For a
Harness that discovers Agent Skills under its own configuration directory, use:

```json
"plugin_capabilities": {
  "skill": {"format": "agent-skills", "directory": "agent-config/skills"}
}
```

The directory is relative to the Harness root. The installer uses the declared
kind, format and directory. The target's runtime must implement that loading
contract. OpenCode and other templates with only the direct Skill capability
use the directory in their declaration. Codex also registers packaged MCP
servers alongside its native configuration. Python tools and middleware hooks
require a custom Harness that implements the `miniagent-python` format.
The `delivery-check` package requires both of those capabilities. Formats
besides Skills use the component entries in `harnessgrad-plugins.json` and
keep their runtime assets under `plugins/`.

Installation requires support for every component. `list --harness` and
`show --harness` report missing capabilities. File and registration conflicts
are checked before publishing the new copy.

### Codex marketplace installation

The bundled Codex template declares
`plugin_capabilities.skill.installation = "codex-marketplace"` in
`harness.json`. HarnessGrad keeps the original library package and builds a
native Codex plugin from its Skill components inside the candidate Harness.
For instance, `k-dense/example@<content-digest>` becomes plugin
`example@k-dense` in Codex:

```text
plugins/.harnessgrad-marketplaces/k-dense/
  .agents/plugins/marketplace.json
  packages/example/
    .codex-plugin/plugin.json
    skills/<skill-name>/SKILL.md
```

Packages from the same publisher share one local marketplace. The package and
Skill names stay unchanged, so two publishers may provide plugins with the
same name or Skills with the same name in different marketplaces. Unqualified
references use the `local` marketplace. Installation rejects a manually
configured marketplace with the same name and a different source, or a second
registration of a selected plugin in candidate `config.toml`. HarnessGrad adds
its plugin entries to the task's copy of the configuration.

The runner registers each required local marketplace with
`codex plugin marketplace add` and installs each selected plugin with
`codex plugin add` in a fresh task-specific `CODEX_HOME`. Older Codex templates
without the marketplace capability keep their direct Skill layout. MCP and
workbench components follow their existing deployment paths.

To update a Codex base already prepared with `harnessgrad harness install`, run
that command again for the same Codex version and installation root. For example:

```sh
harnessgrad harness install codex --version 0.172.0 --install-root /path/to/base-harnesses
```

The installer reuses the installed Codex CLI and registers an updated base with
the marketplace capability. When Console uses a custom installation root, pass
the same directory configured by `HG_CONSOLE_HARNESS_INSTALL_ROOT`.

## Install, replace or remove packages

All changes produce a fresh Harness directory. `--plugin` can be repeated.
Pass `--library` when looking up an imported reference. Upgrades and removals
check installed file digests so candidate edits cannot be overwritten silently.
To uninstall a package with a publisher, pass its `publisher/name` identifier.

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

By default, the workflow snapshots the built-in plugin catalog and metadata
from any configured local library when the run starts. Improve can select
compatible plugins from that catalog, subject to the evaluation protocol. When
a candidate first installs an automatically discovered package, the scheduler
loads it, verifies it against the catalog and pins a local copy for the run.
Installed files and records enter the Harness snapshot used for evaluation.

Set `HG_PLUGIN_LIBRARY` in the workflow's environment to share a local library
across runs. `plugins.library` in the [workflow configuration](domain-customization.md)
takes precedence. A relative `plugins.library` path resolves from the task
configuration's base directory.

Use `plugins.install` to preinstall packages into the baseline. An explicit
`plugins.available` list restricts which packages Improve can install or upgrade.
Set `available` to `[]` to disable automatic additions. The workflow verifies and
pins references in `install` and `available` when the run starts.

```json
"plugins": {
  "install": [],
  "available": ["unit-check@1.0.0"],
  "library": "plugin-library"
}
```

Removing a plugin inherited from the starting Harness requires an explicit
`available` reference with the matching package identifier and valid installed
file receipts. Each proposal must match the current Harness capabilities and pass
normal candidate validation before adoption. Packages declaring network use
require `protocol.network` to be `internet` and external knowledge to be allowed.

## Reinstall a domain plugin bundle

When the frozen result can be reproduced exactly by plugins, the domain workflow
writes `delivery/plugin-bundle.json` and the package ZIP files under
`delivery/plugins/` in the run directory. Copy the entire `delivery/` directory
together. Point `--harness` at the exact starting Base Harness, before the run's
plugin changes, and use a fresh output directory:

```sh
harnessgrad customize plugins install \
  --bundle /path/to/run/delivery/plugin-bundle.json \
  --harness /path/to/exact-base \
  --output /path/to/new-harness
```

The installer checks that the base and the packaged plugins match their pinned
identities. It uses the HarnessGrad package ZIPs directly, and the target
Harness's capabilities determine their installed layout. URL-based imports and
publishing packages as GitHub Release assets are planned separately.
