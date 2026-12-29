import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport, type Plugin } from 'vite';
import type { RegistryEntry, RegistryInspection } from '../../../../../customization/src/registry-contract';
import type { ImportFile, ImportInventory } from '../../../../../customization/src/import-contract';

const { availabilityLabel, canDistribute, canStage, dependencyRows, fileGroups, importSummary } =
  await import(new URL('./importInventory.ts', import.meta.url).href) as typeof import('./importInventory');
const { importablePaths } =
  await import(new URL('./registryInspection.ts', import.meta.url).href) as typeof import('./registryInspection');

const en = (text: string) => text;
const zh = (_text: string, text: string) => text;
const ready = { status: 'ready' as const, reasons: [] };
const blocked = { status: 'blocked' as const, reasons: ['Missing service'] };
const unverified = { status: 'unverified' as const, reasons: [] };

test('preview selection allows library-only imports but refuses an invalid upstream component', () => {
  const inspection: RegistryInspection = {
    source: 'example', plugins: [{ id: 'up', name: 'Upstream', format: 'native', version: '1' }],
    components: [
      { subdir: '', name: 'local', description: '', availability: unverified },
      { subdir: 'skills/lookup', name: 'lookup', description: '', availability: blocked, pluginId: 'up' },
      { subdir: 'skills/missing', name: 'missing', description: '', problem: 'Missing file', pluginId: 'up' },
    ],
  };
  assert.deepEqual(importablePaths(inspection.components), ['', 'skills/lookup']);
  assert.equal(availabilityLabel(unverified, zh), '待核验');
  assert.equal(availabilityLabel(blocked, en), 'Library only');
});

test('library review allows pending dependencies while direct distribution requires readiness', () => {
  assert.equal(canStage({ availability: blocked }), false);
  for (const availability of [ready, unverified]) assert.equal(canStage({ availability }), true);
  for (const availability of [blocked, unverified]) assert.equal(canDistribute({ availability }), false);
  assert.equal(canDistribute({ availability: ready }), true);
  assert.equal(canDistribute({}), true);
  assert.equal(availabilityLabel(ready, zh, 'draft'), '可审核发布');
  assert.equal(availabilityLabel(ready, zh, 'published'), '可用');
  assert.equal(availabilityLabel(ready, zh, 'withdrawn'), '检查通过');
  assert.equal(availabilityLabel(blocked, zh, 'published'), '仅收录');
});

test('import summary counts just the created revisions in a mixed library', () => {
  const entries: RegistryEntry[] = [ready, blocked, unverified, ready].map((availability, i) => ({
    name: 'sample', description: '', scope: 'private', kind: 'local', createdAt: 0, source: 'fixture',
    version: String(i), state: 'draft', sourceId: 'source', key: String(i), id: String(i), availability,
  }));
  assert.equal(importSummary(['0', '1', '2'], entries, zh), '新增草稿 3，可审核发布 1，仅收录 1，待核验 1');
  assert.equal(importSummary([], entries, en), 'The source files have not changed.');
});

test('file groups preserve server choices, reasons and zero-byte files irrespective of extension', () => {
  const files: ImportFile[] = [
    { path: 'scripts/demo.py', action: 'archive', bytes: 0, sha256: 'a'.repeat(64) },
    { path: 'SKILL.md', action: 'install' },
    { path: 'notes.txt', action: 'exclude', reason: 'Excluded by policy' },
    { path: 'scripts/entry.py', action: 'install' },
  ];
  assert.deepEqual(fileGroups(files, zh).map(g => [g.label, g.files]), [
    ['随组件交付', [files[1], files[3]]], ['仅归档', [files[0]]], ['不导入', [files[2]]],
  ]);
  assert.deepEqual(fileGroups([], en), []);
});

test('dependency table combines declarations and inventory without implying a dependency check', () => {
  const rows = dependencyRows({
    requires: [{ name: 'core' }, { name: 'extra', optional: true }],
    runtime: { python: '3.13', packages: ['existing'] },
    dependencies: { python: ['3.13'], packages: ['existing', 'new'], network: true,
      services: ['data'], commands: ['lookup'], notes: ['Review terms'] },
  }, en);
  assert.deepEqual(rows.map(r => r.values), [
    ['core', 'extra (optional)'], ['3.13'], ['existing', 'new'], ['lookup'], ['data'], ['Required'], ['Review terms'],
  ]);
  assert.deepEqual(dependencyRows({}, en), []);
});

const language: Plugin = {
  name: 'inventory-ssr',
  enforce: 'pre',
  load(id) {
    if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
  },
};
const { module: { default: Inventory, InventoryFileList } } = await runnerImport<typeof import('./ImportInventoryView')>(
  fileURLToPath(new URL('./ImportInventoryView.tsx', import.meta.url)), { plugins: [language] },
);
const { module: { default: Inspection } } = await runnerImport<typeof import('./RegistryInspectionView')>(
  fileURLToPath(new URL('./RegistryInspectionView.tsx', import.meta.url)), { plugins: [language] },
);

test('plugin files show their original paths and missing files are separate from downloads', () => {
  const terms: ImportFile = { path: 'LICENSE', sourcePath: 'packages/demo/LICENSE', action: 'install' };
  const stored: ImportFile = { path: 'shared/table.csv', action: 'archive', bytes: 0, sha256: 'a'.repeat(64) };
  const missing: ImportFile = { path: 'shared/chart.bin', action: 'archive', missing: true, reason: 'Only the name is known' };
  const render = (related: ImportFile[], phase: ImportInventory['phase'] = 'imported') =>
    renderToStaticMarkup(createElement(Inventory, { originals: '/originals', inventory: {
      phase, files: [terms], related,
      dependencies: { python: [], packages: [], commands: [], services: [], network: false, notes: [] },
    } }));
  const html = render([stored, missing]);
  assert.match(html, /For delivery 1.*Archive only 1.*Not retrieved 1/);
  assert.match(html, /href="\/originals"/);
  assert.doesNotMatch(render([missing]), /Archive only|href="\/originals"/);
  assert.doesNotMatch(render([stored], 'preview'), /href="\/originals"/);
  const rows = renderToStaticMarkup(createElement(InventoryFileList, {
    files: [terms, stored, missing], related: new Set([stored, missing]),
  }));
  assert.match(rows, /Target path.*LICENSE.*Original path.*packages\/demo\/LICENSE/);
  assert.match(rows, /Plugin source.*shared\/table.csv.*0 bytes.*SHA-256/);
  assert.match(rows, /Plugin source.*shared\/chart.bin.*Only the name is known/);
});

test('an incomplete tree and an empty component match keep the pinned commit, reason and filtered file list', () => {
  const commit = 'c'.repeat(40);
  const render = (extra: Partial<RegistryInspection>) => renderToStaticMarkup(createElement(Inspection, {
    inspection: { source: 'example', plugins: [], components: [], commit, ...extra },
    picked: new Set<string>(), onPick() {}, busy: false,
  }));
  const html = render({ incomplete: true, problem: 'Tree was truncated', sourceFiles: ['lib/tool.py', 'assets/<name>.csv'] });
  assert.ok(html.includes(commit));
  assert.match(html, /Tree was truncated.*Source files 2.*Partial list.*lib\/tool.py/);
  assert.match(html, /assets\/&lt;name&gt;.csv/);
  assert.doesNotMatch(html, /No components found|Selected components|type="checkbox"/);
  const empty = render({ problem: 'No matching SKILL.md', sourceFiles: [] });
  assert.match(empty, /No matching SKILL.md.*Source files 0/);
  assert.doesNotMatch(empty, /Partial list|Selected components/);
});

test('a source-only discovery inspection has no draft action', async () => {
  const { module: { default: Dialog } } = await runnerImport<typeof import('./DiscoveryInspectionDialog')>(
    fileURLToPath(new URL('./DiscoveryInspectionDialog.tsx', import.meta.url)), {
      plugins: [language, {
        name: 'discovery-inspection-ssr', enforce: 'pre',
        resolveId(id) { if (id.endsWith('.css')) return '\0test-css'; },
        load(id) {
          if (id === '\0test-css') return 'export {};';
          if (id.endsWith('/core/navigation.ts')) return 'export const useNavigationGuard = () => {};';
          if (id.endsWith('/core/resources.ts')) return `export const useResource = () => ({ data: {
            plugins: [], components: [], inspectionId: '', sourceFiles: ['README.md'], problem: 'No matching component',
          } });`;
        },
      }],
    },
  );
  const html = renderToStaticMarkup(createElement(Dialog, {
    candidate: { id: 'id', name: 'Demo', description: 'demo', source: { kind: 'github', repo: 'team/demo' },
      listing: { id: 'demo', provider: 'github', url: 'https://github.com/team/demo' }, listings: [] },
    runId: '', onClose() {}, onManage() {},
  }));
  assert.match(html, /No matching component.*README.md/);
  assert.doesNotMatch(html, /customization-discovery-import|Draft destination/);
});
