import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';

const { module: { CustomizationContrasts } } = await runnerImport<typeof import('./CustomizationContrasts')>(
  fileURLToPath(new URL('./CustomizationContrasts.tsx', import.meta.url)), {
    plugins: [{
      name: 'contrast-status',
      load(id) {
        if (id.endsWith('/components/primitives/Feedback.tsx')) return 'export const Copyable = ({ children }) => children;';
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ t: en => en });';
        if (id.endsWith('/core/resources.ts')) return `
          export function useResource(path) {
            const query = new URL(path, 'https://fixture.invalid').searchParams;
            if (query.get('runId') === 'missing') return { error: new Error('offline') };
            const version = { id: 'labels/route@1', name: 'route', historical: true,
              plugin: { name: 'Dispatch', version: '1.0' } };
            const catalog = query.get('includeHistory') === '1' ? [version] : [];
            const harnesses = [{ id: 'codex', versions: ['test'] }, { id: 'opencode', versions: ['2.5.1'] }];
            return { data: { actor: 'fake', available: true, harnesses, catalog } };
          }`;
      },
    }],
  },
);

function render(id: string, contrasts?: Run['contrasts'], patch: Partial<Run> = {}) {
  const run: Run = {
    id, stage: 'ready', mode: 'offline', goal: 'Task', title: 'Task', createdAt: 1, updatedAt: 2,
    harnessVersion: 'test', planner: 'fake', actor: 'fake', activities: [], trial: 'Parcel',
    skills: [{ name: 'route', markdown: '', summary: '', origin: { id: 'labels/route@2', version: '2' } }],
    contrasts, comparisons: [{ kind: 'development', source: 'user',
      check: { label: 'Trial', prompt: 'Parcel', purpose: 'Route', expected: 'B', match: 'exact' } }],
    ...patch,
  };
  return renderToStaticMarkup(createElement(CustomizationContrasts, { run, onCreated() {} }));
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

test('component comparisons require the original harness version even when a newer one is installed', () => {
  const html = render('full', undefined, { harness: 'opencode', harnessVersion: '2.5.0' });
  assert.match(html, /Restore OpenCode 2\.5\.0/);
  assert.match(html, /Recheck installed versions/);
  assert.match(html, /type="submit" disabled/);
  const restored = render('full', undefined, { harness: 'opencode', harnessVersion: '2.5.1' });
  assert.doesNotMatch(restored, /Restore OpenCode/);
});

test('a replay links to both answers and separates instruction loading from invocation outcomes', () => {
  const html = render('full', [{ candidate: 1, report: {
    control: 0, changes: [{ name: 'route', action: 'remove', parts: [] }],
    checks: [{ example: 1, outcome: 'unresolved', scoringConflict: true, before: ['route'], after: [],
      beforeMs: 2800, afterMs: 90,
      observations: { before: [{ name: 'route', access: 'loaded', calls: { failed: 2 } }], after: [] } }],
  } }]);
  for (const text of ['aria-controls="customization-case-1"', 'Instructions loaded', 'Calls failed', 'Not installed',
    'Same answer, conflicting scores', '2.8 s', '90 ms']) assert.ok(html.includes(text), text);
});

test('replay distribution includes this run exactly once and a joint removal explains direction', () => {
  const html = render('full', [{ candidate: 1, report: {
    control: 0, changes: ['route', 'labels'].map(name => ({ name, action: 'remove', parts: [] })),
    checks: [{ example: 1, outcome: 'loss', before: [], after: [],
      repeats: { gain: 1, loss: 2, bothPass: 0, bothFail: 0, unresolved: 2, scoringConflict: true, varied: true } }],
  } }]);
  for (const text of ['data-scope="joint"', 'data-repeat-count="5"', 'Replays including this run',
    'Outcomes varied', 'Improved after removal 1', 'Regressed after removal 2', 'Inconclusive 2',
    'Affected pairs count as inconclusive', 'result applies to the combination']) assert.ok(html.includes(text), text);
});

test('a withheld validation replay cannot disclose variation or conflicts in the collapsed summary', () => {
  const html = render('full', [{ candidate: 1, report: {
    control: 0, changes: [{ name: 'route', action: 'replace', parts: ['source'] }],
    checks: [{ example: 1, outcome: 'unresolved', before: ['hidden observations'], after: [],
      repeats: { gain: 2, loss: 3, bothPass: 0, bothFail: 0, unresolved: 1, scoringConflict: true, varied: true } }],
  } }], { stage: 'paused', comparisons: [{ kind: 'validation', source: 'history',
    check: { label: 'hidden label', prompt: 'Parcel', purpose: 'Route', expected: 'B', match: 'exact' } }] });
  assert.match(html, /Only the source changed/);
  assert.doesNotMatch(html, /Outcomes varied|Scoring conflicts|data-repeat-count|hidden observations|hidden label/);
});

test('several comparisons present one report at a time, prioritizing the selected candidate', () => {
  const html = render('full', [2, 3].map(candidate => ({ candidate, report: {
    control: 1, changes: [{ name: 'route', action: 'edit', parts: ['instructions'] }],
    checks: [{ example: 1, outcome: 'unresolved', before: [], after: [] }],
  } })), { selectedAttempt: 2 });
  assert.match(html, /Select a comparison/);
  assert.match(html, /data-contrast="2"/);
  assert.doesNotMatch(html, /data-contrast="3"|aria-controls="customization-case-1"/);
  assert.match(html, /View answers/);
});
