# HarnessGrad website

The public site is built from this directory on `main` and served at
<https://zjunlp.github.io/HarnessGrad/>. The Git history includes the earlier
`website` branch and the original `zjunlp/HarnessGrad-Hub` site.

## Build and preview

Start at the repository root with Node **22.22.1** and pnpm **10**.

```bash
cd website
pnpm install --frozen-lockfile
pnpm build
pnpm preview
```

Open <http://localhost:4321/HarnessGrad/>. For live editing use `pnpm dev`.
The build reads the checked-in benchmark snapshots, stages the contributor record
from the same checkout and checks the internal links in `dist/`.

The benchmark tables, method pages and charts come from run receipts. To update
them, follow the [export instructions](scripts/export/README.md). The dated
[site reviews](docs/) preserve their original paths and deployment details.

## Deploy

The [Pages workflow](../.github/workflows/deploy.yml) publishes `website/dist/`
when a push to `main` changes this directory, the workflow or the
[contributor record](../docs/contributors.html). For a manual deployment select
**Actions → Deploy site → Run workflow → main**.

Keep the project base `/HarnessGrad/` in hand-authored absolute links. Both
`/HarnessGrad/contributors.html` and the legacy `/HarnessGrad/contributors/`
resolve to the contributor record. Content edit links open files on `main`
under `website/`. The legacy Hub repository manages its own redirect.
