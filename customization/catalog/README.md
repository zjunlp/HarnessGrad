# Project components for quick customization

The preview's [index](index.json) lists the approved versions a designer can select. Listing and search read public metadata only. Selecting a full `publisher/name@version` loads the component, its declared attachments and its MIT notice. Loading does not execute any code or fetch packages.

| Component | What it contributes | Required inputs |
| --- | --- | --- |
| [ocean-water-level-qc](../../harnessgrad/plugins/sources/ocean-water-level-qc/SKILL.md) | Inspect a tide-gauge CSV for gaps, duplicates and invalid samples using the included Python standard-library helper | One series, timestamp and level columns, timezone information |
| [ocean-series-comparison](ocean-series-comparison/SKILL.md) | Pair forecasts or observations and compute comparable errors | Two series with station, time, units and variable definitions |
| [ordered-routing](ordered-routing/SKILL.md) | Apply priority rules to a batch in input order | The business rules, output codes and records |
| [record-extraction](record-extraction/SKILL.md) | Preserve field types and handle missing or conflicting values | Source material and requested fields |
| [preserve-identifiers](preserve-identifiers/SKILL.md) | Project instruction to preserve IDs and leading zeros | Records with IDs |
| [time-offset-guide](time-offset-guide/SKILL.md) | Reference for interpreting time offsets and date boundaries | Local time and offset information |
| [data-quality-report](data-quality-report/SKILL.md) | Markdown template for a review report | Scope, findings and limitations |
| [csv-structure](csv-structure/SKILL.md) | Python tool to check headers and record widths | A UTF-8 CSV file |
| [utc-normalizer](utc-normalizer/SKILL.md) | Local Codex MCP service for UTC conversion | ISO timestamp with explicit offset |

The water-level entry reuses the local [HarnessGrad plugin library](../../docs/harness-plugins.md#local-library-layout). The service looks for `harnessgrad/ocean-water-level-qc/0.1.0/package.zip` under `HG_PLUGIN_LIBRARY`, defaulting to `${XDG_DATA_HOME:-~/.local/share}/harnessgrad/plugins`. If absent, it uses the reviewed source in this checkout. It rejects mismatched version metadata, archive bytes or shared license. The other checkout entries use the [repository license](../../LICENSE).

## Discover approved installed text skills

The nine checkout entries are available independently of the plugin library. The designer can also search and inspect installed versions approved in [local-library.json](local-library.json). The included approval is for K-Dense's distribution of the AHK Strategies multi-perspective decision exercise. It appears only when that version is installed locally.

Use `HG_PREVIEW_LOCAL_CATALOG` to supply the absolute path of another approval file in the same JSON format. An empty array disables local discovery. Setting `HG_PREVIEW_CATALOG_DIR` disables the default local approvals unless you explicitly set both variables. The library and approval file must be controlled by trusted maintainers. Approval requires a human review of the entire package, including offline suitability, subject matter, authorship and redistribution terms. Avoid plugins for hazardous biological work, offensive security or weapons.

For each approved version copy the exact `ref` from its `metadata.json` to `id`, and copy the receipt's `sha256` as written. Add a reviewed description, author and tags. No directory paths or plugin-provided presentation text are sent to the designer. A new release needs its own approval.

Discovery checks only the approved version receipts and file presence. Opening a Skill checks the package contents against the approved receipt, including the shared license. The local reader accepts a single root-level Agent Skill in HarnessGrad's stored ZIP format, optional UTF-8 references, and a single MIT notice. A conflicting license declaration, scripts, hooks or declared tool or runtime requirements prevent selection. A damaged local package may be visible in search and fail when opened.

## Use a curated text catalog

Set `HG_PREVIEW_CATALOG_DIR` to the absolute path of a trusted directory before starting the service. This replaces the default index. Only grant write access to maintainers who review the content, ownership, permission to redistribute and offline use. Index descriptions go to the designer. Selected content goes to the answering model and can become part of the downloaded ZIP. Keep private material out of both.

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

Use unique lowercase Skill names with hyphens, matching the folder and the `name` in `SKILL.md`. Include a `description` and a nonempty body. Each Skill needs a complete `LICENSE` following this repository's MIT template with the actual copyright line. List UTF-8 attachments under `references/` or `assets/` in `files`, or use an empty array. For a project instruction, reference or template, use the same `component` object as in the bundled index. This custom index is text-only. Use the review and publishing flow below to import executable components. Update the version when the contents change.

Run `node --test /absolute/path/to/HarnessGrad/customization/test/{catalog,local-library}.test.ts` from a temporary directory to check the loader's offline fixtures.

## Manage versions in the preview

Open **插件管理** in quick customization. Each import creates a private draft. Inspect the entire instruction, attachments, authorship and usage rights before publishing to **本服务私人目录** or **本项目共享目录**. A published private component is available to runs in that preview. Like other selected components, its content may reach the configured model and a downloaded delivery. Keep secrets and restricted material out of the library.

| Source | Input and update behavior |
| --- | --- |
| GitHub | Enter `owner/repo` or `https://github.com/owner/repo`. Optionally choose a branch, tag or commit and a subfolder such as `skills/order`. The service resolves a commit with the public GitHub API and reads the selected files. A branch or `HEAD` follows changes when you press **检查更新**. A commit stays pinned. Private repositories and credentials are unsupported. |
| Local | Put a folder under `HG_PREVIEW_IMPORT_DIR` and enter its relative name. The default root is `$HG_PREVIEW_DIR/imports`. Keep this directory separate from the private databases. Do not use links or special files. **检查更新** reads the same location again. |
| ZIP | Upload a ZIP containing one or more Skill directories. Supply a subfolder or select batch import when several are present. Use a stable source label (for example `team-docs`) and the same subfolder for later revisions. Without a label, the ZIP digest identifies the source, so a changed archive creates a separate series. |
| Current delivery | Open the panel from a completed run with a successful reinstall check. The importer reads the verified delivery ZIP and its component manifests. It retains the upstream ID, author, version, source, license, derived origin, revision digests, tool entry point, runtime and pinned dependencies where present. It excludes the run goal, evaluation evidence and private revision notes. |
| Public index | Enter the HTTPS address of an exported `index.json`, view the list, inspect the publisher and SHA-256, then choose a component. **检查更新** reads the index again and proposes a new draft if the package changed. |

Each Skill needs a UTF-8 `SKILL.md` with a lowercase hyphenated name, description and body. The importer includes UTF-8 text under `references/` and `assets/`, Python source under `scripts/` and license or attribution files. It also looks for notices above the Skill directory. Other repository files stay outside the package. Check that referenced resources are present. Review scripts as untrusted code. Registry import and export do not run them. A later trial or delivery replay can run selected helpers inside the actor sandbox. An unrecognized license requires manual verification before distribution.

### Preview native plugins and select components

Choose **预览插件并选择组件** for GitHub, a local directory or a ZIP. Include the plugin root in the source. Use the subfolder field to narrow a large repository. Preview reads the plugin declarations, Skill headers and file names. It leaves the registry unchanged. Select the listed components of a plugin together or pick individual directories. Check each resulting draft before publication. Header and file-path errors block selection. Import also validates the file contents, declared entries and delivery receipts.

The preview recognizes `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json` and root `plugin.json` at any depth. It associates the nearest plugin with its `skills/` tree, any explicitly declared relative Skill directories and a root Skill. Several host manifests in the same directory describe one group. Codex takes precedence for the displayed name and version, followed by Claude and the root declaration. Conflicting licenses stop import. Different source directories with the same display name retain distinct identities.

Native configuration stays outside the installed files. The preview reports unsupported native MCP servers, Hooks, dependency declarations, commands and extensions as gaps. For example, an IoWarp Skill can be read while its CLIO connections still need a separate integration. A service-only package can appear in preview with no selectable components. Selecting the entire group imports the supported Skill directories. It never grants access to upstream services, runs setup commands or installs host extensions. Retain the original archive if you need the complete native package.

A component carries its plugin ID, name, upstream version, manifest type, revision and gaps. GitHub uses the commit as its revision. Local and ZIP sources use a digest of the native manifests and detected gaps. Component content has its own SHA-256. When the upstream version is absent, the preview uses a revision prefix. **检查更新** creates a new draft even for an upstream declaration change. If the parent identity changes or disappears, import the source again. Grouped delivery, a single component download and a public release preserve the source association. Existing standalone Skills still work without a parent declaration.

### Declare a component type

The bundled catalog keeps the same declaration in the index for search and next to each typed source for direct imports. For a local folder, plain ZIP or GitHub repository, place an optional `component.json` beside each `SKILL.md`. A plain directory without a declaration is a regular `skill`. The declaration may contain only `kind` (required), `entry`, `requires` and `runtime`. Use paths relative to that directory.

| `kind` | Contents and behavior |
| --- | --- |
| `skill` | Standard Skill. Omit `entry`. |
| `instruction` | Project instructions from the body of `SKILL.md`. Omit `entry` and scripts. Delivery combines the bodies in manifest order in a root `AGENTS.md`. |
| `reference` | Read-only material. Include a nonempty `entry` under `references/` and name it in the body. Omit scripts. |
| `template` | Read-only example or output layout. Include a nonempty `entry` under `assets/` and name it in the body. Omit scripts. |
| `tool` | Shared Python helper. Provide a nonempty `scripts/*.py` entry and name it in the body. |
| `mcp` | Local Python standard-input/output MCP server. Provide a nonempty `scripts/*.py` entry. Explain the available tools in the body. This requires Codex, which is inferred if omitted. |

For example, a directory with `SKILL.md`, `assets/rows.csv` and the following `component.json` supplies a template. Its body can say “Use the header in `assets/rows.csv`. Keep all column names and their order.”

```json
{
  "kind": "template",
  "entry": "assets/rows.csv",
  "requires": [{ "name": "field-guide", "optional": true }]
}
```

Each dependency uses its installation `name` and can pin a component digest in `sha256`. A standalone export keeps those declarations. Install required dependencies separately. The combination is checked again at delivery. `runtime` can declare `harness` (`codex` or `pi`) and `python` (for example `>=3.10`). Only the Python standard library is available. The service rejects third-party packages, custom commands, launch arguments and environment overrides.

Deliveries and individual downloads use the root `manifest.json` to preserve type, entry, dependencies, runtime, origin and component digest. Keep that manifest and the entire archive when reimporting. The importer compares any accompanying `component.json` with the manifest. It reconstructs and verifies the expected `AGENTS.md` and `codex-mcp.toml` even when selecting just one component from the archive. The importer never installs repository configuration. Review the generated MCP settings and installation instructions before manually enabling the server. If an update drops a previously declared non-default type, restore its declaration or explicitly declare the intended replacement type and review the new draft.

### Storage and access

The default import budget is 1 MiB. Set `HG_PREVIEW_IMPORT_BYTES` in bytes for both Console and the preview to change it. This bounds expanded ZIP data, selected file contents and each public index or package download. Batch imports are atomic. A rejected file leaves the existing versions intact.

The private SQLite library lives in `$HG_PREVIEW_DIR/library`, with `HG_PREVIEW_DIR` defaulting to `~/.local/share/harnessgrad/preview`. The project library defaults to `$HG_PREVIEW_DIR/project-library`. Project versions require an existing run, and only that project's runs discover them. On the home screen, project publication is unavailable until you open a project. Project versions saved before project IDs were recorded remain in SQLite and stay hidden. To use them again, reimport the original source in the intended project and review it.

To share versions between trusted services with the same project ID, point `HG_PREVIEW_PROJECT_LIBRARY` to the same separate, writable directory on a filesystem with SQLite locking. Each service keeps its own private directory and drafts. Private releases are available across projects on that service. Use separate preview data directories for different owners. Console assumes one trusted service owner and has no per-browser login. Protect database files and the Console itself with appropriate access controls.

Each source has its own version series, for example `hg-private-8b03042f0a135381397eaa01/order@1.0.0`. The publisher segment distinguishes sources, subdirectories, tracked refs and project scope. The upstream version and commit remain separate. Publishing exposes the newest live revision of each source. Two sources offering `order` can be reviewed, updated and withdrawn independently. A single installation can contain only one of them. Updates create fresh drafts without replacing a live version. Existing private IDs remain readable. Withdrawing removes that revision from selection and restores the previous live one if available. Retained history includes withdrawn snapshots. This does not recall previously downloaded files. **下载 ZIP** exports one published component for manual installation under `.agents/skills/` in a Codex or Pi project.

## Prepare and consume a public release

1. In **插件管理**, select **选入公开发版包** for each published version you intend to distribute. Choose at most one version per component name.
2. Check all files for private material. Provide an accurate author, license and public HTTPS source for each component. Preserve required attribution and license files. Explicitly confirm permission to publish the selected files publicly.
3. Choose **下载公开发版包**. Unpack `harnessgrad-release.zip` locally and review the resulting `index.json` and individual archives such as `order-1.0.0.zip`. The export substitutes public provenance for internal IDs and local paths. Text inside Skill files is preserved.
4. If authorized, manually host the extracted files together in one static HTTPS directory or attach them individually to a public GitHub Release. The service never uploads them. Share the direct address of `index.json`. Use a stable path to track updates or a versioned location to keep a fixed release.
5. Recipients choose **公开索引**. The service checks that each selected ZIP matches its SHA-256 and verifies the package manifest before creating a draft. A matching digest checks consistency with the index. Independently verify the publisher and source before approving a release.

The index has format `harnessgrad-skill-index-v1`. Each entry includes a name, version, description, author, license, public source, sibling ZIP filename and SHA-256. New exports also include the portable `component` declaration. Imports verify it against the package manifest when present. Older indexes without this field remain readable. Public downloads require direct HTTPS URLs without user credentials, query parameters, custom ports or IP literals. The client checks DNS at connection time. Static hosts must serve the files directly. GitHub Release links may redirect to GitHub's own release asset host.

When selecting a plugin as a group, the agent sees the components published from the same source, scope, plugin and revision at the start of its session. Names alone cannot merge two repositories, and duplicate destinations disable grouped selection. An unpublished component stays out of the group. Review the preview's unsupported capabilities before deciding whether to import a subset.

The same actions are available under `/api/preview/library` through the local Console. Append `?runId=<run-id>` to every project operation, including downloads and version changes. You may pass `projectId` for the project root or include both IDs to check they match. The service looks up the run and resolves the project. A run import must match that project. Without project context only the service owner's private library is visible. For planning, `searchSkills(query, projectId?)` and `readSkill(id, projectId?)` use the project from the current run.

| Method and suffix | Purpose |
| --- | --- |
| `GET /` (omit trailing slash) and `GET /{key}` | List versions and inspect one snapshot |
| `POST /inspect` | Preview `github`, `local` or `zip` with the same source fields as import. Returns `plugins`, `components`, the source label and the resolved GitHub commit where applicable. Each component contains its repository-relative `subdir`, a name, description, optional `pluginId` and any blocking `problem`. |
| `POST /import` | Submit `kind`, `source`, optional `scope`, `subdir`, `ref` and `batch`. To import a subset, send `subdirs` with the exact relative paths returned by preview, including the selected subfolder prefix. The root path is an empty string. Supply `expectedCommit` to reject a changed GitHub commit. For `zip`, supply base64 data as `source` and an optional `zipSource` label. For `index`, include the chosen `name` and `sha256`. |
| `POST /{key}/publish`, `POST /{key}/update`, `POST /{key}/withdraw` | Publish with `{"reviewed":true}`, check for changes or withdraw |
| `GET /{key}/download` | Download an individual published version |
| `POST /release` | Send `{"confirmedPublic":true,"selected":[{"key":"…","author":"…","license":"…","source":"https://example.org/source"}]}` for an explicitly approved local export |
| `POST /index` | Preview a public index with `{"source":"https://example.org/skills/index.json"}` |

Run `node --test /absolute/path/to/HarnessGrad/customization/test/{registry,registry-native,delivery,catalog,local-library}.test.ts` from a temporary directory. Registry tests use temporary SQLite files and synthetic GitHub and index responses. The optional native Codex test requires `HG_CODEX_BIN`.
