import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogEntry, Component, Run } from '../../../../../customization/contract';

const { replacements, contrastInput, contrastPlan } =
  await import(new URL('./contrastInput.ts', import.meta.url).href) as typeof import('./contrastInput');

const installed: Component = {
  name: 'format', markdown: '', summary: '', origin: { id: 'proj/format@1', version: '1' },
};
const catalog: CatalogEntry = { id: 'proj/format@2', version: '2', name: 'format', description: 'Formatter' };

test('replacements exclude the installed ID, other names, kinds and incompatible harnesses', () => {
  const entries: CatalogEntry[] = [
    catalog, { ...catalog, id: installed.origin!.id }, { ...catalog, id: 'x', name: 'other' },
    { ...catalog, id: 'y', component: { kind: 'tool' } },
    { ...catalog, id: 'z', component: { runtime: { harness: 'pi' } } },
  ];
  assert.deepEqual(replacements(installed, entries), [catalog]);
  assert.deepEqual(replacements(installed, entries, 'pi'), [catalog, entries[4]]);
  assert.deepEqual(replacements(installed, entries.slice(1)), []);
});

test('MCP replacements include portable services and only the matching harness-specific services', () => {
  const component = { ...installed, kind: 'mcp' as const };
  const portable: CatalogEntry = { ...catalog, component: { kind: 'mcp' } };
  const targets = ['codex', 'pi', 'opencode', 'deepseek-harness'] as const;
  const pinned: CatalogEntry[] = targets.map(harness => ({
    ...catalog, id: harness + '/format@2', component: { kind: 'mcp', runtime: { harness } },
  }));
  for (const [index, harness] of targets.entries())
    assert.deepEqual(replacements(component, [portable, ...pinned], harness), [portable, pinned[index]]);
});

test('joint removals prune only newly orphaned tools, preserve standalone services and reject removal of the last component', () => {
  const items: Component[] = [
    { ...installed, name: 'one', requires: [{name: 'shared'}] },
    { ...installed, name: 'two', requires: [{name: 'shared'}] },
    { ...installed, name: 'shared', kind: 'tool', requires: [{name: 'mcp'}] },
    { ...installed, name: 'mcp', kind: 'mcp' },
    { ...installed, name: 'independent', kind: 'tool' },
  ];
  const choices = new Map<string, string | null>([['two', null]]);
  assert.deepEqual(contrastPlan(items, choices, true).orphans, []);
  choices.set('one', null);
  const plan = contrastPlan(items, choices, true);
  assert.deepEqual(plan.orphans, ['shared', 'mcp']);
  assert.deepEqual(plan.variant, { remove: ['one', 'two'], replace: [], pruneUnusedTools: true });
  assert.equal(plan.empty, false);
  assert.equal(contrastPlan(items.slice(0, -1), choices, true).empty, true);
  choices.set('shared', 'tool@2');
  assert.equal(contrastPlan(items, choices, true).conflict, 'shared');
  const broken = contrastPlan(items, new Map([['shared', null]]), false);
  assert.equal(broken.dependent, 'one');
  assert.equal(broken.dependency, 'shared');
});

test('contrast requests lock the public trial to its parent and omit private acceptance fields', () => {
  const run: Run = {
    id: 'prior', title: 'Test', goal: 'Sort', stage: 'ready', mode: 'offline', harness: 'pi', harnessVersion: '1.0',
    createdAt: 1, updatedAt: 1, planner: 'fake', actor: 'fake', activities: [], trial: 'Sort the input file',
    fileTask: { inputs: { 'a.txt': '2,1' }, outputs: { 'b.txt': '1,2' } },
    validation: { prompt: 'reserved', expected: 'private' }, additionalValidations: [{ prompt: 'other', expected: 'secret' }],
  };
  const plan = contrastPlan([installed], new Map([['format', catalog.id]]), true);
  assert.equal(contrastInput({ ...run, harness: 'deepseek-harness', actorWireApi: 'openai-responses' },
    plan.variant).actorWireApi, 'openai-responses');
  assert.equal(plan.empty, false);
  assert.deepEqual(contrastInput(run, plan.variant), {
    reuseSkill: true, parentId: run.id, goal: run.goal, harness: 'pi', harnessVersion: '1.0', trial: run.trial, fileTask: run.fileTask,
    variant: { remove: [], replace: [{ name: 'format', catalogId: 'proj/format@2' }], pruneUnusedTools: false },
  });
});
