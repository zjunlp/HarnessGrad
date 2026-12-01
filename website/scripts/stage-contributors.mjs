import { copyFile } from 'node:fs/promises';

// Publish the contributor record from the same checkout as the site.
await copyFile(
  new URL('../../docs/contributors.html', import.meta.url),
  new URL('../dist/contributors.html', import.meta.url),
);
