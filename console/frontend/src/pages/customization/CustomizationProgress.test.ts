import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Activity, Run, Stage } from '../../../../../customization/contract';

const { module: { default: CustomizationRun } } = await runnerImport<typeof import('./CustomizationRun')>(
  fileURLToPath(new URL('./CustomizationRun.tsx', import.meta.url)), {
    plugins: [{
      name: 'customization-ssr',
      enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('.css')) return '\0test-css';
      },
      load(id) {
        if (id === '\0test-css') return 'export {};';
        if (id.endsWith('/primitives/Toast.tsx')) return 'export const useToast = () => () => {};';
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
      },
    }],
  },
);

const started: Activity = { role: 'planner', at: 2000, text: 'model event', model: { phase: 'started' } };
const action: Activity = { role: 'planner', at: 1500, text: 'listed plugins' };
function render(activities: Activity[], stage: Stage = 'planning', firstTurn = false, changes: Partial<Run> = {}) {
  const run: Run = {
    id: 'fixture', stage, title: 'Fixture', goal: 'Task', createdAt: 1000, updatedAt: 3000, activities,
    mode: 'offline', harnessVersion: 'test', planner: 'fixture', actor: 'fixture',
    steps: firstTurn ? [] : [{
      tool: 'list_plugins', summary: 'listed plugins', startedAt: 1100, endedAt: 1500, outcome: 'done',
    }],
    ...changes,
  };
  return renderToStaticMarkup(createElement(CustomizationRun, {
    run, onCreated() {}, control() {}, activate() {}, activating: false,
  }));
}

test('baseline and previous runs link directly to Customize Harness', () => {
  const html = render([], 'planning', true, { baselineId: 'base+1', parentId: 'previous' });
  assert.ok(html.includes('href="/domain.html?run=base%2B1"'));
  assert.ok(html.includes('href="/domain.html?run=previous"'));
});

test('completed packages link to the customization API', () => {
  const downloadUrl = '/api/customization/runs/fixture/download';
  assert.ok(render([], 'ready', true, { downloadUrl }).includes('href="' + downloadUrl + '"'));
  assert.doesNotMatch(render([], 'ready', true, { downloadUrl: '/api/other/download' }), /id="customization-download"/);
});

test('completed runs keep rejected revisions inspectable and show missing probes beside measured grades', () => {
  const first = {
    kind: 'development' as const, source: 'user' as const,
    check: { label: 'Route', prompt: 'Parcel', expected: 'B', match: 'exact' as const, purpose: 'Sort' },
    candidate: { output: 'B', skillRead: true, durationMs: 10 },
    candidateVerdict: { status: 'pass' as const, reason: 'OK' },
  };
  const second = { ...first, check: { ...first.check, label: 'Follow up', prompt: 'Crate' } };
  const snapshot = {
    comparisons: [first, second],
    attempts: [
      { reason: 'Route', skills: [], changes: ['Add routing rules'], comparisons: [first] },
      { reason: 'Sort', skills: [], changes: ['Edit routing rules'], comparisons: [first, second] },
    ],
  };
  const html = render([], 'unchanged', true, snapshot);
  assert.match(html, /id="customization-evidence"/);
  assert.match(html, /data-revision="1"[^]*?aria-haspopup="dialog"[^]*?Add routing rules[^]*?1 \/ 1[^]*?Missing 1/);
  assert.match(html, /data-revision="2"[^]*?Edit routing rules[^]*?2 \/ 2/);
  assert.doesNotMatch(render([], 'paused', true, snapshot), /id="customization-evidence"/);
});

test('agent actions and saved imports preserve the upstream link and the exact component revision', () => {
  const listing = { provider: 'github' as const, id: 'team/repo', url: 'https://github.com/team/repo' };
  const html = render([], 'planning', true, {
    steps: ['search_plugins', 'inspect_plugin', 'import_plugin'].map(tool => ({
      tool, startedAt: 1000, endedAt: 1050, outcome: 'done', summary: 'plugin action',
    })),
    discoveries: [{
      candidate: {
        id: 'remote', listing, listings: [listing], name: 'Demo', description: 'Example',
        source: { kind: 'github', repo: 'team/repo' },
      },
      catalogId: 'test/demo@1', version: '1.0.0', subdir: 'plugins/demo',
    }],
  });
  for (const label of ['Search public plugins', 'Inspect a public plugin', 'Import plugin components',
    'Imported components', 'Demo 1.0.0', 'test/demo@1', 'plugins/demo', 'href="https://github.com/team/repo"']) {
    assert.ok(html.includes(label));
  }
});

test('the run shows provider activity even if no plugin was imported', () => {
  const html = render([], 'planning', true, { pluginSearches: { 'skills-sh': { searches: 3, withResults: 2, failures: 1 } } });
  for (const label of ['Plugin sources', 'skills.sh', 'With errors', '<td>3</td><td>2</td><td>1</td>']) {
    assert.ok(html.includes(label));
  }
});

test('answer evidence distinguishes Node.js and Python scripts, including failed modules', () => {
  const html = render([], 'ready', true, { trial: 'Example', candidate: {
    output: 'done', durationMs: 300, skillRead: false,
    executions: [
      { kind: 'node', component: 'report', entry: 'scripts/main.mjs', status: 'succeeded' },
      { kind: 'node', component: 'report', entry: 'lib/convert.cjs', status: 'failed' },
      { kind: 'python', component: 'report', entry: 'helpers/total.py', status: 'succeeded' },
    ],
  } });
  assert.equal(html.match(/Node\.js script/g)?.length, 2);
  assert.equal(html.match(/Python script/g)?.length, 1);
  assert.match(html, /data-execution="node" data-status="failed"/);
  assert.match(html, /report\/lib\/convert\.cjs/);
});

test('an early review separates deferred conditions from other missing evidence', () => {
  const item = { requirement: 'Order', method: 'Observe', description: 'Order', status: 'missing' as const };
  const html = render([], 'ready', true, {
    rounds: [{
      at: 2000, candidate: 1, feedback: 'Revise', comparisons: [],
      acceptance: {
        id: 'review', startedAt: 1200, updatedAt: 2000, status: 'completed', candidate: 1,
        notes: [], cases: [], proofs: [], deferred: ['C2'],
        conditions: [{ ...item, id: 'C1', status: 'failed' }, { ...item, id: 'C2' }, { ...item, id: 'C3' }],
      },
    }],
  });
  assert.match(html, /Conditions left to check: 1/);
  assert.equal(html.match(/>Deferred</g)?.length, 1);
  assert.equal(html.match(/>Not checked</g)?.length, 1);
});

test('queue time, accumulated work and deadlines are distinct on the run page', (t) => {
  t.mock.method(Date, 'now', () => 6200);
  const queued = render([], 'queued', true);
  assert.match(queued, /Queued for 3s/);
  assert.doesNotMatch(queued, /Total runtime|Time left/);
  const running = render([started], 'planning', true, { elapsedMs: 60200, resumedAt: 4000, deadlineAt: 14000 });
  assert.match(running, /Total runtime 1m 2s/);
  assert.match(running, /Time left this session 8s/);
  assert.doesNotMatch(render([started]), /Time left/);
});

test('the default panel shows a single live wait before and after the first tool, including during review', (t) => {
  t.mock.method(Date, 'now', () => 6200);
  const concurrent = render([action, started, { at: 3000, role: 'reviewer', text: 'review progress' }]);
  assert.match(concurrent, /id="customization-current-activity"[^]*?review progress/);
  for (const html of [render([started], 'planning', true), render([action, started]), concurrent]) {
    assert.equal(html.match(/Waiting for a model response \(4s\)/g)?.length, 1);
    assert.doesNotMatch(html, /model event/);
  }
  assert.doesNotMatch(render([action]), /customization-current-activity|customization-model-wait/);
});

test('reply, failure and interruption end the live indicator without losing request history', () => {
  for (const phase of ['completed', 'failed'] as const) {
    const html = render([action, started, { ...started, at: 3200, model: { phase, durationMs: 1200 } }]);
    assert.doesNotMatch(html, /customization-model-wait/);
    assert.match(html, phase === 'completed' ? /Model replied after 1\.2s/ : /Model request failed after 1\.2s/);
  }
  for (const stage of ['pausing', 'paused', 'queued', 'failed', 'cancelled'] as const) {
    assert.doesNotMatch(render([started], stage), /customization-model-wait/);
  }
  const resumed = render([started, { at: 2200, role: 'service', text: 'resumed' }, action]);
  assert.doesNotMatch(resumed, /customization-model-wait/);
});
