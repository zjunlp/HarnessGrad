# Harness plugin library

A plugin is a versioned package of components. The repository contains two
[example packages](../tests/fixtures/plugins) that you can import from a
HarnessGrad checkout. `unit-check` contains a Skill. `delivery-check` contains a
tool, a final answer hook and a browser workbench.

```sh
harnessgrad customize plugins import tests/fixtures/plugins/unit-check \
  --version 1.0.0 --library /path/to/plugin-library
harnessgrad customize plugins import tests/fixtures/plugins/delivery-check \
  --version 1.0.0 --library /path/to/plugin-library
harnessgrad customize plugins list --library /path/to/plugin-library
harnessgrad customize plugins show delivery-check@1.0.0 \
  --library /path/to/plugin-library --harness base_harness/codex
```

Listing and showing a plugin read the local and official version metadata.
Installation and export load the selected package, downloading an official
version if the local library does not already have it.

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
  --publisher k-dense --version 0.1.0 --library /path/to/plugin-library
```

Use `--publisher` to keep packages from different publishers in distinct
namespaces. A qualified reference looks like `k-dense/example@0.1.0`. Imports
without a publisher use references such as `example@0.1.0`. Pass `--version`
to select an exact `X.Y.Z` version, or let the library start at `0.1.0` and
assign a new patch version when the contents change. Repeating an import with
the same contents and no explicit version reuses the existing version. Each
version permanently identifies one set of package contents.

Use the printed `ref` to select the package. Its digest binds files, executable
bits and declared resource requirements. The import records the source and, for
a Git import, the selected commit and subdirectory. Imports read the bytes
without executing package code. A package is limited to 128 files and 2 MiB of
unpacked data. The ZIP has a separate 8 MiB read limit. Catalogs, install records,
marketplace indexes, and delivery manifests are read as metadata and checked
against their own formats. Review files that will execute as part of the Harness
before you select the package. A standalone Skill can declare requirements at import through
`--requires-external-knowledge` or `--requires-network`. These declarations are
recorded in the portable manifest, so they survive export and re-import.

### Local library layout

```text
k-dense/example/0.1.0/
  package.zip
  metadata.json
  presentation.json
.licenses/
  <digest>
```

The library uses the `_local/` directory for imports without a publisher.
`metadata.json` records the reference, content SHA-256, source and any shared
license and notice files. The library stores each distinct root-level license
or notice file once under `.licenses/`, including its copyright information.
Git subdirectory imports inherit missing license and notice files from the
closest enclosing directories at the pinned commit. The library restores
those files when it loads the payload from `package.zip`.

The optional `presentation.json` holds a short, plain-text description and a usage
excerpt for the Console details panel. The description comes from the package
manifest, its sole Skill's frontmatter, or the README introduction, in that order.
Usage comes from a matching heading in the README or the Skill. Console reads
these excerpts and the recorded names of root-level legal files from the local
metadata when opening a plugin's details.

Imports and on-demand installations index this text when saving a package. To
index versions already in the local library, run:

```sh
harnessgrad customize plugins refresh-metadata
```

Use `--library /path/to/plugins` to select another local library. This offline
command reads each unindexed installed ZIP once. The output reports updated and
skipped counts and lists versions that could not be indexed. It adds display
sidecars while preserving package content and recorded version identity.

### Export a standalone ZIP

Use `export` to prepare a single file for sharing or publishing. The exported
ZIP includes the package contents and its applicable license and notice files.

```sh
harnessgrad customize plugins export k-dense/example@0.1.0 \
  --library /path/to/plugin-library --output k-dense--example-0.1.0.zip
```

## Official catalog and on-demand installation

The [official catalog](../harnessgrad/plugins/catalog.json) lists exact versions
with descriptions, domain and category tags, requirements, upstream sources,
licenses, and release URLs. The Console's Plugin library shows official
availability and local presence for each version. The default library for the
CLI, Console, and customization is
`${XDG_DATA_HOME:-~/.local/share}/harnessgrad/plugins`. Set `HG_PLUGIN_LIBRARY`
to use a different directory.

Catalog metadata is cached locally, with the copy shipped with HarnessGrad
available as a fallback. Set `HG_PLUGIN_CATALOG_OFFLINE=1` to use the local and
cached catalog without fetching the catalog or any official ZIP. A download
places the verified version in the local library. Future installations can
reuse it. The evaluator separately applies rules for plugin network use.

The customization Console shows how many catalog versions the chosen Harness
and evaluation rules allow the Improve Agent to install. The same rules apply
when the Agent prepares a candidate. An uncached official package is unavailable
if catalog downloads are disabled. The workflow selects and installs packages as
needed during improvement.

[Ocean Water Level QC](../harnessgrad/plugins/sources/ocean-water-level-qc/SKILL.md)
uses a supplied CSV and Python's standard library. It can be imported directly
from a checkout for an evaluation that runs offline.

```sh
harnessgrad customize plugins import harnessgrad/plugins/sources/ocean-water-level-qc \
  --publisher harnessgrad --version 0.1.0 --library /path/to/plugin-library
```

```sh
harnessgrad customize plugins show simongfarmer/argo@0.1.0
harnessgrad customize plugins install --harness base_harness/codex \
  --plugin simongfarmer/argo@0.1.0 --output /path/to/new-harness
```

### Publish an official package

Confirm the pinned source and its redistribution terms. A release can hold ZIPs
for multiple plugin versions. Export the version as
`PUBLISHER--NAME-VERSION.zip` with its license and notices. Generate its catalog
entry from the same local version:

```sh
harnessgrad customize plugins catalog-entry simongfarmer/argo@0.1.0 \
  --description 'Download and parse Argo temperature, salinity, and pressure profiles.' \
  --domain ocean --category data-access --license MIT \
  --upstream-repository https://github.com/SimonGFarmer/skills \
  --upstream-commit 8268eff08bdfc993f7ecc582581691e8d9c4bc2e \
  --upstream-path skills/argo --release-tag plugins-2026-12-04
```

Attach each standalone ZIP to its `plugins-*` GitHub Release and publish
the batch as a public prerelease. Reserve the Latest label for core project
releases. The catalog uses the exact release tag and ZIP URL. Verify the public
asset URLs, then add the entries to
`harnessgrad/plugins/catalog.json`.
Publish changed content under a new package version so existing references keep
working. Catalog readers fetch the updated file from the default branch.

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
For instance, `k-dense/example@0.1.0` becomes plugin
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

Each Codex launch uses a fresh `CODEX_HOME`. The runner registers the local
marketplaces with `codex plugin marketplace add` and installs the selected
plugins with `codex plugin add` before running the task step. Older Codex
templates without the marketplace capability load Skills directly. MCP and
workbench components use their own installation paths.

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
  --plugin unit-check@1.0.0 --library /path/to/plugin-library --output /path/to/new-harness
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

By default, the workflow snapshots local and official plugin metadata when the
run starts. Improve can select compatible plugins from that catalog, subject to
the evaluation protocol. For a selected version, the scheduler uses the local
package or downloads the official ZIP, verifies the package against the run's
catalog, and pins a copy for the run. Installed files and records enter the
Harness snapshot used for evaluation.

Set `HG_PLUGIN_LIBRARY` in the workflow's environment to share a local library
across runs. `plugins.library` in the [workflow configuration](domain-customization.md)
takes precedence. A relative `plugins.library` path resolves from the task
configuration's base directory.

Use `plugins.install` to preinstall packages into the baseline. An explicit
`plugins.available` list restricts which packages Improve can install or upgrade.
An explicit list also disables plugin authoring for the run. Set `available`
to `[]` to disable automatic additions. The workflow pins
preinstalled packages when the run starts. Official packages named only in
`available` are eligible for download if Improve selects them.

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

### Search, create, and revise plugins during customization

Improve uses `search_plugins` to search the run's catalog by keyword and filter
by domain, category, or component kind. Results indicate which versions the
current candidate can install and why other results are blocked. `read_plugin` lists the files in an exact
version or reads one of its text files. When downloads are enabled, opening
an uncached official package downloads it into the local library and pins a
copy under `plugin-pins/` in the run directory. Improve can inspect the current
Harness through the read-only `read_candidate_file` tool. It submits candidate
modifications through `plugin_changes`.

When `plugins.available` is omitted, Improve can call `save_plugin_draft` to
create a private, immutable version and receive its exact reference. A draft
declares its package `name` and a list of package-relative file edits. Each edit has
a `path` and one of `content` for text, `content_b64` for bytes, or
`"delete": true` for a file in the draft. A draft begins with a `plugin.json`
and its declared components, or with a standalone `SKILL.md`. Components must
match the target Harness's declared formats and the evaluation protocol.

To revise a package, set `base` to an exact version in the run's catalog.
The scheduler retains unchanged files, inherited license and notice files,
resource requirements and source provenance. Each version uses the
`generated/<name>` publisher and package name. Its ZIP is pinned under
`plugin-pins/` in the run directory.
Improve may save multiple alternatives and include only the exact references
it chooses in `plugin_changes.install`. It can read, revise, or select a
private version marked `run_draft` later in the same run. In `remove`, list
the package identifiers to remove, including the old identifier when
replacing a package. A successfully staged proposal is tied to the current
adopted Harness and exact package contents. If applying it fails, the Main
Agent can retry the saved operation when the failure is recoverable or ask
Improve to reconsider the selection.

When the run freezes, the scheduler adds generated versions still installed in
the adopted snapshot to the configured local library. It keeps the evaluated
version references and package contents.
`delivery.json` records published and failed entries under `plugin_bundle.library`.
If local library promotion fails, that status becomes `pending`. Retry it from
the frozen run in Console or with `harnessgrad customize workflow resume --run-dir <run-directory>`.
Official publishing follows the [release and catalog process](#publish-an-official-package).

## Reinstall a domain plugin bundle

The workflow writes `delivery/plugin-bundle.json` and copies the pinned package
ZIPs under `delivery/plugins/`. Each plugin ZIP includes applicable license and
notice files. A complete delivery can be used independently of `plugin-pins/`.
When a required delivery file is missing or damaged, follow the
[frozen delivery recovery steps](domain-customization.md#reinstall-a-frozen-delivery).

Copy the entire `delivery/` directory from the run, or use **Download plugin
bundle** in Console and extract the downloaded ZIP. Keep `plugin-bundle.json`
and its `plugins/` directory together. Point `--harness` at the exact prepared
Base Harness the run started from, including its runtime binding, and choose
a fresh output directory. The same adapter and CLI versions can have different
bindings when their installation paths differ.

```sh
harnessgrad customize plugins install \
  --bundle /path/to/run/delivery/plugin-bundle.json \
  --harness /path/to/exact-base \
  --output /path/to/new-harness
```

The installer checks that the base and the packaged plugins match their pinned
identities. It uses the HarnessGrad package ZIPs directly, and the target
Harness's capabilities determine their installed layout.
