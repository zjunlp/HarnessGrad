# Local skills for quick customization

The preview's [index](index.json) lists the approved versions a designer can select. Listing and search read public metadata only. Selecting a full `publisher/name@version` loads the Skill, its declared attachments and its MIT notice. Loading does not execute any code or fetch packages.

| Skill | What it contributes | Required inputs |
| --- | --- | --- |
| [ocean-water-level-qc](../../harnessgrad/plugins/sources/ocean-water-level-qc/SKILL.md) | Inspect a tide-gauge CSV for gaps, duplicates and invalid samples using the included Python standard-library helper | One series, timestamp and level columns, timezone information |
| [ocean-series-comparison](ocean-series-comparison/SKILL.md) | Pair forecasts or observations and compute comparable errors | Two series with station, time, units and variable definitions |
| [ordered-routing](ordered-routing/SKILL.md) | Apply priority rules to a batch in input order | The business rules, output codes and records |
| [record-extraction](record-extraction/SKILL.md) | Preserve field types and handle missing or conflicting values | Source material and requested fields |

The water-level entry reuses the local [HarnessGrad plugin library](../../docs/harness-plugins.md#local-library-layout). The service looks for `harnessgrad/ocean-water-level-qc/0.1.0/package.zip` under `HG_PLUGIN_LIBRARY`, defaulting to `${XDG_DATA_HOME:-~/.local/share}/harnessgrad/plugins`. If absent, it uses the reviewed source in this checkout. It rejects mismatched version metadata, archive bytes or shared license. The three text skills use the [repository license](../../LICENSE).

## Discover approved installed text skills

The four checkout entries are available independently of the plugin library. The designer can also search and inspect installed versions approved in [local-library.json](local-library.json). The included approval is for K-Dense's distribution of the AHK Strategies multi-perspective decision exercise. It appears only when that version is installed locally.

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

Use unique lowercase Skill names with hyphens, matching the folder and the `name` in `SKILL.md`. Include a `description` and a nonempty body. Each Skill needs a complete `LICENSE` following this repository's MIT template with the actual copyright line. List only UTF-8 attachments under `references/` in `files`, or use an empty array. The loader rejects linked files and scripts in custom catalogs. Update the version when the contents change.

Run `node --test /absolute/path/to/HarnessGrad/customization/test/{catalog,local-library}.test.ts` from a temporary directory to check the loader's offline fixtures.
