import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogEntry } from '../../../../../customization/contract';
import type { PluginSource } from '../../../../../customization/src/plugin-contract';
import type { ImportInput, RegistryInspection } from '../../../../../customization/src/registry-contract';

const { catalogPlugin, deliveryConfigPaths, groupComponents, licenseLabel, matchesComponent } =
  await import(new URL('./componentTypes.ts', import.meta.url).href) as typeof import('./componentTypes');
const { importablePaths, inspectionGroups, selectedImport, togglePaths } =
  await import(new URL('./registryInspection.ts', import.meta.url).href) as typeof import('./registryInspection');

const plugin: PluginSource = {
  id: 'provider/collection', name: 'Text workshop', format: 'claude', version: '4.2', revision: 'abcdef',
  manifest: '.claude-plugin/plugin.json', gaps: ['Unsupported hook'],
};
const standalone: CatalogEntry = { id: 'old', name: 'Old', version: '1', description: 'Legacy' };
const entries: CatalogEntry[] = [
  { ...standalone, id: 'A', plugin, version: '1' },
  standalone,
  { ...standalone, id: 'B', component: { plugin }, version: '2' },
  { ...standalone, id: 'C', plugin: { ...plugin, revision: 'fedcba' } },
  { ...standalone, id: 'D', plugin: { ...plugin, version: '5' } },
  { ...standalone, id: 'E', plugin: { ...plugin, id: 'another/collection' } },
  { ...standalone, id: 'F' },
];

test('plugin grouping preserves standalone entries, local versions and different upstream snapshots', () => {
  const groups = groupComponents(entries, catalogPlugin);
  assert.deepEqual(groups.map(group => group.items.map(item => item.id)), [['A', 'B'], ['old'], ['C'], ['D'], ['E'], ['F']]);
  assert.deepEqual(groups[0].items.map(item => item.version), ['1', '2']);
  assert.equal(groups[0].plugin, plugin);
  assert.equal(groups[1].plugin, undefined);
  assert.equal(groups[2].plugin?.revision, 'fedcba');
  const isolated = groupComponents(entries.slice(0, 3), catalogPlugin, item => item.id === 'A' ? 'private' : 'project');
  assert.equal(isolated.length, 3);
});

test('the catalog displays conflicting declarations as a searchable status', () => {
  const zh = (_en: string, label: string) => label;
  const item = { ...standalone, license: 'CONFLICT' };
  assert.equal(licenseLabel(item.license, zh), '许可声明不一致');
  assert.ok(matchesComponent(item, '', '许可声明不一致', zh));
  assert.equal(licenseLabel('Apache-2.0', zh), 'Apache-2.0');
});

test('catalog search includes the published plugin, its manifest and revision without losing the component type filter', () => {
  const en = (label: string) => label;
  for (const text of ['text WORKSHOP', 'provider/collection', 'claude', 'plugin.json', '4.2', 'abcdef']) {
    assert.ok(matchesComponent(entries[2], 'skill', text, en));
    assert.ok(!matchesComponent(entries[2], 'tool', text, en));
    assert.ok(!matchesComponent(standalone, '', text, en));
  }
});

const inspection: RegistryInspection = {
  source: 'https://example.test/owner/project', commit: 'c'.repeat(40), plugins: [
    plugin, { ...plugin, id: 'service-only', gaps: ['Server cannot be adapted'] },
  ],
  components: [
    { subdir: 'packages/one', name: 'one', description: 'First', pluginId: plugin.id },
    { subdir: 'packages/two', name: 'two', description: 'Second', pluginId: plugin.id },
    { subdir: '', name: 'root', description: 'Standalone' },
  ],
};

test('inspection shows a native package with gaps even if it has no importable components', () => {
  const groups = inspectionGroups(inspection);
  assert.deepEqual(groups.map(group => group.items.map(item => item.subdir)), [['packages/one', 'packages/two'], [], ['']]);
  assert.deepEqual(groups[1].plugin?.gaps, ['Server cannot be adapted']);
  assert.equal(groups[2].plugin, undefined);
  assert.deepEqual(inspectionGroups({ ...inspection, plugins: [], components: [] }), []);
});

test('whole-package toggles preserve independent selections and exact paths including the repository root', () => {
  const prior = new Set(['']);
  const paths = inspectionGroups(inspection)[0].items.map(item => item.subdir);
  const all = togglePaths(prior, paths, true);
  assert.deepEqual([...prior], ['']);
  assert.deepEqual([...all], ['', 'packages/one', 'packages/two']);
  assert.deepEqual(togglePaths(all, paths, false), prior);
  const partial = togglePaths(all, ['packages/two'], false);
  const input: ImportInput = { kind: 'github', ref: 'main', scope: 'project', source: inspection.source, batch: true };
  assert.deepEqual(selectedImport(input, inspection, partial), {
    kind: 'github', ref: 'main', scope: 'project', source: inspection.source,
    subdirs: ['packages/one', ''], expectedCommit: inspection.commit,
  });
});

test('an empty or stale selection never turns into a full import and local folders keep root-relative subdirectories', () => {
  const input: ImportInput = { kind: 'local', source: 'workspace', subdir: 'packages', batch: true };
  assert.equal(selectedImport(input, inspection, new Set()), undefined);
  assert.equal(selectedImport(input, inspection, new Set(['packages/one', 'missing'])), undefined);
  assert.deepEqual(selectedImport(input, inspection, new Set(['packages/two'])), {
    kind: 'local', source: 'workspace', subdir: 'packages', subdirs: ['packages/two'],
  });
});

test('an unsupported native capability remains visible but is excluded from both batch and partial imports', () => {
  const problem = { ...inspection.components[0], problem: 'Unavailable native capability' };
  const preview = { ...inspection, components: [problem, ...inspection.components.slice(1)] };
  const group = inspectionGroups(preview)[0];
  assert.equal(group.items[0].problem, problem.problem);
  assert.deepEqual(importablePaths(group.items), ['packages/two']);
  assert.deepEqual(importablePaths(preview.components), ['packages/two', '']);
  const input: ImportInput = { kind: 'zip', source: 'archive' };
  assert.equal(selectedImport(input, preview, new Set([problem.subdir])), undefined);
  assert.equal(selectedImport(input, preview, new Set([problem.subdir, ''])), undefined);
});

test('deliveryConfigPaths remains available when a ready package has archiveSha256 without downloadUrl', () => {
  const baseRun = {
    id: 'r1', stage: 'ready' as const, harness: 'codex' as const, harnessVersion: '1.0',
    title: 't', goal: 'g', mode: 'offline' as const, createdAt: 1, updatedAt: 2,
    planner: 'p', actor: 'a', activities: [],
    skills: [
      { name: 'inst', kind: 'instruction' as const, markdown: '', summary: '' },
      { name: 'srv', kind: 'mcp' as const, markdown: '', summary: '' },
    ],
  };
  assert.deepEqual(
    deliveryConfigPaths({ ...baseRun, delivery: { archiveSha256: 'a'.repeat(64) } }).map(p => p.archive),
    ['AGENTS.md', 'codex-mcp.toml'],
  );
  assert.deepEqual(deliveryConfigPaths({ ...baseRun, downloadUrl: undefined, delivery: {} }), []);
  assert.deepEqual(deliveryConfigPaths({ ...baseRun, stage: 'unchanged', delivery: { archiveSha256: 'a'.repeat(64) } }), []);
});
