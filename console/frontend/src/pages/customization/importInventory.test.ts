import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RegistryEntry, RegistryInspection } from '../../../../../customization/src/registry-contract';
import type { ImportFile } from '../../../../../customization/src/import-contract';

const { availabilityLabel, canDistribute, dependencyRows, fileGroups, importSummary } =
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

test('publishing, downloading and public releases require readiness even for a previously published version', () => {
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
