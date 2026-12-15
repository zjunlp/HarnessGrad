import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';

const { module: { PreviewContrasts } } = await runnerImport<typeof import('./PreviewContrasts')>(
  fileURLToPath(new URL('./PreviewContrasts.tsx', import.meta.url)), {
    plugins: [{
      name: 'contrast-status',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
        if (id.endsWith('/core/resources.ts')) return `
          export function useResource(path) {
            const query = new URL(path, 'https://fixture.invalid').searchParams;
            if (query.get('runId') === 'missing') return { error: new Error('offline') };
            const version = { id: 'labels/route@1', name: 'route', historical: true,
              plugin: { name: 'Dispatch', version: '1.0' } };
            const catalog = query.get('includeHistory') === '1' ? [version] : [];
            return { data: { actor: 'fake', available: true, catalog } };
          }`;
      },
    }],
  },
);

function render(id: string, contrasts?: Run['contrasts']) {
  const run: Run = {
    id, stage: 'ready', mode: 'offline', goal: 'Task', title: 'Task', createdAt: 1, updatedAt: 2,
    harnessVersion: 'test', planner: 'fake', actor: 'fake', activities: [], trial: 'Parcel',
    skills: [{ name: 'route', markdown: '', summary: '', origin: { id: 'labels/route@2', version: '2' } }],
    contrasts, comparisons: [{ kind: 'development', source: 'user',
      check: { label: 'Trial', prompt: 'Parcel', purpose: 'Route', expected: 'B', match: 'exact' } }],
  };
  return renderToStaticMarkup(createElement(PreviewContrasts, { run, onCreated() {} }));
}

test('a single installed component can be compared to a clearly marked earlier release', () => {
  const html = render('full');
  assert.match(html, /Replace with labels\/route@1/);
  assert.match(html, /Dispatch 1\.0, Earlier release/);
  assert.match(html, /type="submit" disabled/);
});

test('a single installed component keeps the retry action on catalog failure', () => {
  const html = render('missing');
  assert.match(html, /Could not load the component catalog/);
  assert.match(html, /Reload component catalog/);
  assert.match(html, /type="submit" disabled/);
});

test('a replay links to both answers and separates instruction loading from invocation outcomes', () => {
  const html = render('full', [{ candidate: 1, report: {
    control: 0, changes: [{ name: 'route', action: 'remove', parts: [] }],
    checks: [{ example: 1, outcome: 'unresolved', scoringConflict: true, before: ['route'], after: [],
      beforeMs: 2800, afterMs: 90,
      observations: { before: [{ name: 'route', access: 'loaded', calls: { failed: 2 } }], after: [] } }],
  } }]);
  for (const text of ['aria-controls="preview-case-1"', 'Instructions loaded', 'Calls failed', 'Not installed',
    'Same answer, conflicting scores', '2.8 s', '90 ms']) assert.ok(html.includes(text), text);
});
