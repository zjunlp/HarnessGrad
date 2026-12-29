# Project components for customization

The team maintains customization methods. A fresh service starts with an empty catalog of business components. Import third-party packages into the [private or project registry](#manage-versions-in-console), configure a trusted text catalog, or let the designer create project-specific components. The planner can also inspect and import third-party components for a single run. A saved delivery remains usable without its original catalog.

The planner's `list_plugins` inventory shows both uses. A method entry (`purpose: method`) belongs to the customization agent. Use the component ID and numeric version with `apply_method`. Scripted methods require project authorization and a successful test. Only active, visible methods are listed. The inventory omits their source project, body, script and usage history. A target entry (`purpose: target`) belongs to the answering harness. Only these entries can be selected for trials and delivery. A shared source or name grants no additional permissions.

## Try the examples

Set the following variable from the repository root before starting a test service. Unset it to return to the normal catalog. Only this exact repository directory permits the bundled example scripts. Tests set their own fixture path.

```sh
export HG_CUSTOMIZATION_CATALOG_DIR="$PWD/customization/examples/catalog"
```

The [example index](../../customization/examples/catalog/index.json) lists the following ten fixtures. Listing and search read public metadata only. Selecting a full `publisher/name@version` loads the component, declared attachments and MIT notice. Loading does not run plugin code or fetch packages.

| Component | What it contributes | Required inputs |
| --- | --- | --- |
| [ocean-water-level-qc](../../customization/examples/catalog/ocean-water-level-qc/SKILL.md) | Inspect a tide-gauge CSV for gaps, duplicates and invalid samples using the included Python standard-library helper | One series, timestamp and level columns, timezone information |
| [ocean-series-comparison](../../customization/examples/catalog/ocean-series-comparison/SKILL.md) | Pair forecasts or observations and compute comparable errors | Two series with station, time, units and variable definitions |
| [ordered-routing](../../customization/examples/catalog/ordered-routing/SKILL.md) | Apply priority rules to a batch in input order | The business rules, output codes and records |
| [record-extraction](../../customization/examples/catalog/record-extraction/SKILL.md) | Preserve field types and handle missing or conflicting values | Source material and requested fields |
| [preserve-identifiers](../../customization/examples/catalog/preserve-identifiers/SKILL.md) | Project instruction to preserve IDs and leading zeros | Records with IDs |
| [time-offset-guide](../../customization/examples/catalog/time-offset-guide/SKILL.md) | Reference for interpreting time offsets and date boundaries | Local time and offset information |
| [data-quality-report](../../customization/examples/catalog/data-quality-report/SKILL.md) | Markdown template for a review report | Scope, findings and limitations |
| [csv-structure](../../customization/examples/catalog/csv-structure/SKILL.md) | Python tool to check headers and record widths | A UTF-8 CSV file |
| [utc-normalizer](../../customization/examples/catalog/utc-normalizer/SKILL.md) | Local Python stdio MCP service for Codex, Pi, OpenCode and DeepSeek Harness | ISO timestamp with explicit offset |
| [consciousness-council](../../customization/examples/catalog/consciousness-council/SKILL.md) | Compare options through simulated perspectives and separate facts, assumptions and values | Decision, options, constraints and evidence |

The [UTC component](../../customization/examples/catalog/utc-normalizer/component.json) requires Python 3.10 or newer and leaves `runtime.harness` unset. To compare its behavior across CLIs, select `harnessgrad/utc-normalizer@1.1.0` in separate runs. Ask the answering harness to call `normalize_time` with `{"timestamp":"2024-03-01T00:15:00.1234567890+05:30"}`. Check for a [successful native call](scripts.md#reading-the-evidence) and the result `2024-02-29T18:45:00.1234567890Z`. A timestamp without an offset should produce a tool error. The [offline fixture](../../customization/test/utc-normalizer.test.ts) checks the Python protocol and conversion directly. CLI discovery and use require separate checks.

## Sources and notices

These examples retain the IDs and notices used by earlier deliveries. The designer searches the configured index, if any, and published entries in the [private and project registries](#manage-versions-in-console). The service does not scan a user installation directory or load package archives during discovery. To add an installed Skill, import its directory or ZIP, review the draft and publish it in the intended scope.

- HarnessGrad components use the [repository MIT license](../../LICENSE). The water-level Skill preserves the original script, instructions and [notice](../../customization/examples/catalog/ocean-water-level-qc/LICENSE) from HarnessGrad commit `a6b63c5a7404a99e172335d40b80589a2aa1af77`.
- AHK Strategies (`ashrafkahoush-ux`) created the council exercise. The [K-Dense distribution](https://github.com/K-Dense-AI/scientific-agent-skills/tree/4c84072e38c381581b8217a314211d24cc20a4d3/skills/consciousness-council) identifies the Skill as version 1.2. This catalog retains the package identifier `k-dense/consciousness-council@0.1.0`, the original attribution, the reference and the [K-Dense MIT license](../../customization/examples/catalog/consciousness-council/LICENSE.md). The perspectives are generated by one model and provide no independent verification.

## Use a curated text catalog

Set `HG_CUSTOMIZATION_CATALOG_DIR` to the absolute path of a trusted directory before starting the service. Only grant write access to maintainers who review the content, ownership, permission to redistribute and offline use. Index descriptions go to the designer. Selected content goes to the answering model and can become part of the downloaded ZIP. Keep private material out of both.

A minimal directory contains these files.

```text
index.json
list-check/
  SKILL.md
  LICENSE
  references/
    fields.md
```

Example `index.json` with one entry

```json
[
  {
    "id": "example/list-check@1.0.0",
    "description": "Check the fields in a supplied list.",
    "author": "Example Team",
    "tags": ["list", "fields"],
    "files": ["references/fields.md"]
  }
]
```

Use unique lowercase Skill names with hyphens, matching the folder and the `name` in `SKILL.md`. Include a `description` and a nonempty body. Each Skill directory needs a complete `LICENSE` following this repository's MIT template with the actual copyright line. For a notice named `LICENSE.md` or `LICENSE.txt`, specify its exact name in the entry's `licenseFile` field. The downloaded bundle preserves the filename. List UTF-8 attachments under `references/` or `assets/` in `files`, or use an empty array. For a project instruction, reference or template, use the same `component` object as in the example index. This custom index is text-only. Use the review and publishing flow below to import executable components. Update the version when the contents change.

Run `node --test /absolute/path/to/HarnessGrad/customization/test/catalog.test.ts` from a temporary directory to check the loader's offline fixtures.

## Manage versions in Console

Open **插件库 → 导入与管理** in Console. Each import creates a private draft. Inspect the entire instruction, attachments, authorship and usage rights before publishing to **本服务私人目录** or **本项目共享目录**. A published private component is available to runs on that service. Like other selected components, its content may reach the configured model and a downloaded delivery. Keep secrets and restricted material out of the library.

| Source | Input and update behavior |
| --- | --- |
| GitHub | Enter `owner/repo` or `https://github.com/owner/repo`. Optionally choose a branch, tag or commit and a subfolder such as `skills/order`. The service resolves a commit with the public GitHub API and reads the selected files. A branch or `HEAD` follows changes when you press **检查更新**. A commit stays pinned. Private repositories and credentials are unsupported. |
| Local | Put a folder under `HG_CUSTOMIZATION_IMPORT_DIR` and enter its relative name. The default root is `$HG_CUSTOMIZATION_DIR/imports`. Keep this directory separate from the private databases. Do not use links or special files. **检查更新** reads the same location again. |
| ZIP | Upload a ZIP containing one or more Skill directories. Supply a subfolder or select batch import when several are present. Use a stable source label (for example `team-docs`) and the same subfolder for later revisions. Without a label, the ZIP digest identifies the source, so a changed archive creates a separate series. |
| Current delivery | Open the panel from a completed run with a successful reinstall check and active distribution permissions. A whole-version export block, an unverified archive or a restricted component can prevent this import. Withdrawing a separate development example stops its reuse without withdrawing the component. The importer reads the verified delivery ZIP and its component manifests. It retains the upstream ID, author, version, source, license, derived origin, revision digests, tool entry point, runtime and pinned dependencies where present. It excludes the run goal, evaluation evidence and private revision notes. |
| Public index | Enter the HTTPS address of an exported `index.json`, view the list, inspect the publisher and SHA-256, then choose a component. **检查更新** reads the index again and proposes a new draft if the package changed. |

Each Skill needs a UTF-8 `SKILL.md` with a lowercase hyphenated name, description and body. The importer keeps supported UTF-8 attachments at their original relative paths, including data tables, JSON specifications, requirement files, Python source under `scripts/` and license notices. It looks for notices above the Skill directory too. The [import inventory](library.md) records which files are installable, privately archived or excluded. Tests, binary attachments and unsupported source files can be inspected in the private originals ZIP. Credentials, host configuration, caches and compiled programs are excluded. Check that referenced resources are present. Review scripts as untrusted code. Registry import and export do not run them. A later trial or delivery replay can run selected helpers inside the actor sandbox. An unrecognized license permits isolated trials in the service. Use the [license review endpoint](library.md#隔离试用与许可证) to record authorization for a particular version before personal installation, download, sharing or public release. An explicit trial restriction still applies.

### Preview native plugins and select components

Choose **预览插件并选择组件** for GitHub, a local directory or a ZIP. Include the plugin root in the source. Use the subfolder field to narrow a large repository. Preview reads the plugin declarations, Skill headers and file names. It leaves the registry unchanged. Select the listed components of a plugin together or pick individual directories. Check each resulting draft before publication. Header and unsafe path errors block selection. Import reads the contents and checks entries, dependencies and delivery receipts. An accepted draft can still be unavailable. Review its file inventory and dependency report before publishing.

The preview recognizes `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json` and root `plugin.json` at any depth. It associates the nearest plugin with its `skills/` tree, any explicitly declared relative Skill directories and a root Skill. Several host manifests in the same directory describe one group. Codex takes precedence for the displayed name and version, followed by Claude and the root declaration. Conflicting licenses stop import. Different source directories with the same display name retain distinct identities.

Native configuration stays outside the installed files. The preview reports unsupported native MCP servers, Hooks, dependency declarations, commands and extensions as gaps. For example, an IoWarp Skill can be read while its CLIO connections still need a separate integration. A service-only package can appear in preview with no selectable components. Selecting the entire group imports the supported Skill directories. The host plugin’s optional MCP and application integrations are listed as gaps. Required external services, unsupported programs and network dependencies can prevent publication. A component awaiting Python packages can be reviewed for use in customization. Prepare the candidate before its first trial. Direct download and public release require a ready component. Test files alone do not create runtime requirements. It never grants access to upstream services, runs setup commands or installs host extensions. Retain the original archive if you need the complete native package.

A component carries its plugin ID, name, upstream version, manifest type, revision and gaps. GitHub uses the commit as its revision. Local and ZIP sources use a digest of the native manifests and detected gaps. Component content has its own SHA-256. When the upstream version is absent, the preview uses a revision prefix. **检查更新** creates a new draft even for an upstream declaration change. If the parent identity changes or disappears, import the source again. Grouped delivery, a single component download and a public release preserve the source association. Existing standalone Skills still work without a parent declaration.

### Declare a component type

The example catalog keeps the same declaration in the index for search and next to each typed source for direct imports. For a local folder, plain ZIP or GitHub repository, place an optional `component.json` beside each `SKILL.md`. A plain directory without a declaration is a regular `skill`. The declaration may contain only `kind` (required), `entry`, `requires`, `runtime` and `dependencies`. Use paths relative to that directory. The importer rejects arbitrary launch commands and environment overrides.

| `kind` | Contents and behavior |
| --- | --- |
| `skill` | Standard Skill. Omit `entry`. |
| `instruction` | Project instructions from the body of `SKILL.md`. Omit `entry` and scripts. Delivery combines the bodies in manifest order in a root `AGENTS.md`. |
| `reference` | Read-only material. Include a nonempty `entry` under `references/` and name it in the body. Omit scripts. |
| `template` | Read-only example or output layout. Include a nonempty `entry` under `assets/` and name it in the body. Omit scripts. |
| `tool` | Shared Python helper. Provide a nonempty `scripts/*.py` entry and name it in the body. |
| `mcp` | [Local Python stdio MCP server](scripts.md#local-mcp-services). Provide a nonempty `scripts/*.py` entry and describe its tools in the body. Omit `runtime.harness` to share it across Codex, Pi, OpenCode and DeepSeek Harness. |

For example, a directory with `SKILL.md`, `assets/rows.csv` and the following `component.json` supplies a template. Its body can say “Use the header in `assets/rows.csv`. Keep all column names and their order.”

```json
{
  "kind": "template",
  "entry": "assets/rows.csv",
  "requires": [{ "name": "field-guide", "optional": true }]
}
```

Each dependency uses its installation `name` and can pin a component digest in `sha256`. A standalone export keeps those declarations. Install required dependencies separately. The combination is checked again at delivery. `runtime` can declare `harness` (`codex`, `pi` or `opencode`) and `python` (for example `>=3.10.1`). The default runtime provides the Python standard library. The host can [prepare compatible wheels](scripts.md#dependency-scope-and-probes) for each component on demand. A preview reports declared requirements. Test the installed component to check how it runs. The local MCP server still uses the standard library only. Import never installs requirements, launches commands or applies upstream environment overrides.

Deliveries and individual downloads use the root `manifest.json` to preserve type, entry, dependencies, runtime, origin and component digest. Keep the entire archive when reimporting. The importer compares any accompanying `component.json` with the manifest. Even when selecting one component, it reconstructs and verifies the expected project files, including `AGENTS.md` and the target CLI's `codex-mcp.toml`, `pi-mcp.json` or `opencode-mcp.json` when applicable. A missing, altered or unexpected MCP configuration blocks import. The importer never installs upstream configuration.

An explicit `runtime.harness` restricts the component to that CLI. If the declared runtime does not reproduce the recorded component digest, the importer rejects the archive. To support additional CLIs, review the original source, publish a new version without the restriction and test it on each target. If an update drops a previously declared non-default type, restore its declaration or explicitly declare the intended replacement type and review the new draft.

### Storage and access

The default import budget is 1 MiB. Set `HG_CUSTOMIZATION_IMPORT_BYTES` in bytes for both Console and the preview to change it. This bounds expanded ZIP data, selected file contents and each public index or package download. Batch imports are atomic. A rejected file leaves the existing versions intact.

The private SQLite library lives in `$HG_CUSTOMIZATION_DIR/library`, with `HG_CUSTOMIZATION_DIR` defaulting to `~/.local/share/harnessgrad/customization-v2`. The owner-only project library defaults to `$HG_CUSTOMIZATION_DIR/project-library` and uses personal-use permission. Configuring an external project library requires permission to share with project members. Project versions require an existing run, and only that project's runs discover them. On the home screen, project publication is unavailable until you open a project. Both libraries require [matching database formats](recovery.md#database-formats).

To share versions between trusted services with the same project ID, point `HG_CUSTOMIZATION_PROJECT_LIBRARY` to the same separate, writable directory on a filesystem with SQLite locking. Each service keeps its own private directory and drafts. Private releases are available across projects on that service. Use separate service data directories for different owners. Console assumes one trusted service owner and has no per-browser login. Protect database files and the Console itself with appropriate access controls.

Each source has its own version series, for example `hg-private-8b03042f0a135381397eaa01/order@1.0.0`. The publisher segment distinguishes sources, subdirectories, tracked refs and project scope. The upstream version and commit remain separate. Publishing exposes the newest live revision of each source. Two sources offering `order` can be reviewed, updated and withdrawn independently. A single installation can contain only one of them. Updates create fresh drafts without replacing a live version. Existing private IDs remain readable. Withdrawing removes that revision from selection and restores the previous live one if available. Retained history includes withdrawn snapshots. This does not recall previously downloaded files.

**下载组件 ZIP** exports one published component for installation under `.agents/skills/`. For an MCP service with no `runtime.harness` restriction, choose the target CLI beside the download button. Console preselects the current run's answering harness or falls back to Codex. This selects the [project configuration](delivery.md#安装本地-mcp-服务) without changing the component digest. The archive can record the chosen `harness` but contains no `harnessVersion` or reinstallation result. To check a specific version, run the component with that answering harness and download the resulting delivery.

## Prepare and consume a public release

1. In **插件管理**, select **选入公开发版包** for each published version you intend to distribute. Choose at most one version per component name.
2. Check all files for private material. Provide an accurate author, license and public HTTPS source for each component. Preserve required attribution and license files. Explicitly confirm permission to publish the selected files publicly.
3. Choose **下载公开发版包**. Unpack `harnessgrad-release.zip` locally and review the resulting `index.json` and individual archives such as `order-1.0.0.zip`. Each MCP archive uses the CLI specified by `runtime.harness` or defaults to Codex when unrestricted. The export substitutes public provenance for internal IDs and local paths. Text inside Skill files is preserved.
4. If authorized, manually host the extracted files together in one static HTTPS directory or attach them individually to a public GitHub Release. The service never uploads them. Share the direct address of `index.json`. Use a stable path to track updates or a versioned location to keep a fixed release.
5. Recipients choose **公开索引**. The service checks that each selected ZIP matches its SHA-256 and verifies the package manifest before creating a draft. A matching digest checks consistency with the index. Independently verify the publisher and source before approving a release.

The index has format `harnessgrad-skill-index-v1`. Each entry includes a name, version, description, author, license, public source, sibling ZIP filename and SHA-256. Exports include the portable `component` declaration. On import this field is optional. If present, it must match the package manifest. Public downloads require direct HTTPS URLs without user credentials, query parameters, custom ports or IP literals. The client checks DNS at connection time. Static hosts must serve the files directly. GitHub Release links may redirect to GitHub's own release asset host.

The inventory groups only entries from the same source, scope, plugin and revision. The `pluginIds` selection binds the exact ordered member IDs and available content digests. Each planning session keeps its initial library IDs. Withdrawing a member removes it from both `list_plugins` and `search_skills` and invalidates the previous group selection. An earlier published revision already in the snapshot may become visible again. Review the group again before selecting it. Start a new session for library releases published after the snapshot. Use `catalogIds` to choose individual components, including compatible members of a mixed package. Review known capability gaps even when every listed entry is available. Duplicate destinations disable group selection.

The first read of a component in a run pins its files and attribution. Later reads, including resumed proposals, check the saved copy against the published version. A changed or withdrawn version cannot silently replace an inspected component. Publish a new version to offer changed files. When an imported component names an unpinned dependency from another source, use `catalogIds` to select it explicitly or `retain` to keep the previous provider. Required members of the same plugin and exact content locks can be resolved automatically. The assembled candidate pins transitive dependencies by content before trial and delivery.

Each new proposal, comparison variant or child run that reinstalls the parent bundle checks the assembled components against current publication in this project. The check covers direct choices, `retain`, `take`, local derivatives and automatically resolved dependencies. Drop a withdrawn component and its consumers or explicitly choose a reviewed replacement. A separately reviewed and published derivative has its own publication. Withdrawal leaves historical controls, evidence and downloaded ZIPs readable. Resuming an already locked job preserves its original component snapshot.

Delivery manifests preserve the catalog's source and release groups even when two publishers use the same plugin name and version. The opaque `pluginGroup` on a component must agree with its installation plan. The ZIP omits the local `catalogGroup`. On reimport, the library preserves those partitions within the new publisher's scope.

The same actions are available under `/api/customization/library` through the local Console. Append `?runId=<run-id>` to every project operation, including downloads and version changes. You may pass `projectId` for the project root or include both IDs to check they match. The service looks up the run and resolves the project. A run import must match that project. Without project context only the service owner's private library is visible. For planning, `searchSkills(query, projectId?)` and `readSkill(id, projectId?)` use the project from the current run.

Remote network operations (`POST /index`, `POST /inspect` and `POST /import` for `github` or `index` sources, and `POST /{key}/update` for remote sources) enforce the live `toolNetwork` outbound policy before contacting GitHub or public indexes. The list reports the required project permission as `projectUse`. Personal downloads check self-use rights. Shared and public releases check the selected files, their sources and the corresponding audience. Both `GET /{key}/download` and `POST /release` attach integrity and view headers: `X-HarnessGrad-SHA256`, `X-HarnessGrad-Scope`, `X-HarnessGrad-View-Source`, `X-HarnessGrad-View-Seq` and `X-HarnessGrad-Auth-Generation`.

| Method and suffix | Purpose |
| --- | --- |
| `GET /` (omit trailing slash) and `GET /{key}` | List versions and inspect one snapshot |
| `POST /inspect` | Preview `github`, `local` or `zip` with the same source fields as import. Returns `plugins`, `components`, the source label and the resolved GitHub commit where applicable. Each component contains its repository-relative `subdir`, a name, description, optional `pluginId` and any blocking `problem`. |
| `POST /import` | Submit `kind`, `source`, optional `scope`, `subdir`, `ref` and `batch`. To import a subset, send `subdirs` with the exact relative paths returned by preview, including the selected subfolder prefix. The root path is an empty string. Supply `expectedCommit` to reject a changed GitHub commit. For `zip`, supply base64 data as `source` and an optional `zipSource` label. For `index`, include the chosen `name` and `sha256`. |
| `POST /{key}/publish`, `POST /{key}/update`, `POST /{key}/withdraw` | Publish this version to its chosen audience, check for changes or withdraw |
| `GET /{key}/download` | Download an individual published version. For a portable MCP service, set `?harness=pi`, `?harness=opencode`, `?harness=deepseek-harness` or `?harness=codex` (default) to select the generated configuration. For a project download use e.g. `?runId=<run-id>&harness=pi`. An invalid target returns HTTP 400. A target incompatible with the component returns HTTP 409. |
| `POST /release` | Send `{"confirmedPublic":true,"selected":[{"key":"…","author":"…","license":"…","source":"https://example.org/source"}]}` for an explicitly approved local export |
| `POST /index` | Preview a public index with `{"source":"https://example.org/skills/index.json"}` |

Run `node --test /absolute/path/to/HarnessGrad/customization/test/{registry,registry-native,delivery,catalog}.test.ts` from a temporary directory. Registry tests use temporary SQLite files and synthetic GitHub and index responses. The optional native Codex test requires `HG_CODEX_BIN`.
