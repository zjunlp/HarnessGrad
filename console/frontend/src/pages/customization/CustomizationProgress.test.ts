import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { ProcessTab } from './processView.ts';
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
function render(activities: Activity[], stage: Stage = 'planning', firstTurn = false, changes: Partial<Run> = {}, initialTab?: ProcessTab) {
  const run: Run = {
    id: 'fixture', stage, title: 'Fixture', goal: 'Task', createdAt: 1000, updatedAt: 3000, activities,
    mode: 'offline', harnessVersion: 'test', planner: 'fixture', actor: 'fixture',
    steps: firstTurn ? [] : [{
      tool: 'list_plugins', summary: 'listed plugins', startedAt: 1100, endedAt: 1500, outcome: 'done',
    }],
    ...changes,
  };
  return renderToStaticMarkup(createElement(CustomizationRun, {
    run, initialTab, onCreated() {}, control() {}, activate() {}, activating: false,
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
  const overview = render([], 'unchanged', true, snapshot);
  assert.match(overview, /id="customization-version-summary"/);
  assert.doesNotMatch(overview, /id="customization-versions"/);
  const html = render([], 'unchanged', true, snapshot, 'versions');
  assert.match(html, /id="customization-versions"/);
  assert.match(html, /data-version="1"[^]*?aria-haspopup="dialog"[^]*?Add routing rules[^]*?data-result="pass"[^]*?data-result="missing"/);
  assert.match(html, /data-version="2"[^]*?Edit routing rules[^]*?data-result="pass"[^]*?data-result="pass"/);
  assert.doesNotMatch(render([], 'paused', true, snapshot), /id="customization-versions"/);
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
  } }, 'experiments');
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
  }, 'acceptance');
  assert.match(html, /Conditions left to check: 1/);
  assert.equal(html.match(/>Deferred</g)?.length, 1);
  assert.equal(html.match(/>Not checked</g)?.length, 1);
});

test('case labels and answer evidence use each review round’s own coverage', () => {
  const comparisons: Run['comparisons'] = [{
    kind: 'validation', source: 'agent',
    check: { label: 'Parcel', prompt: 'Private task', expected: 'B', match: 'exact', purpose: 'Route' },
    review: { status: 'accept', reason: 'Private review', covers: ['Route（Cold）'], novelCoverage: [] },
    originalVerdict: { status: 'pass', reason: 'OK' },
  }];
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1200, updatedAt: 2000, status: 'completed', candidate: 1, notes: [], cases: [],
    conditions: [{ id: 'C1', requirement: 'Order', description: 'Keep order', method: 'Compare rows',
      kind: 'behavior', status: 'passed', proofIds: ['P1'] }],
    proofs: [{ id: 'P1', at: 1900, kind: 'verify_python', status: 'pass', summary: 'Private answer',
      comparison: 1, conditionIds: ['C1'] }],
  };
  const item = { requirement: 'Order', source: 'goal' as const, checks: [1] };
  const run: Partial<Run> = {
    policy: 'independent', comparisons,
    coverage: [{ ...item, status: 'unverified', independent: [] }],
    rounds: [{ at: 2000, candidate: 1, feedback: 'Revise', comparisons, acceptance,
      coverage: [{ ...item, status: 'passed', independent: [1] }] }],
  };
  const html = render([], 'ready', true, run, 'acceptance') + render([], 'ready', true, run, 'experiments');
  assert.match(html, /aria-controls="customization-round-1-case-1"[^>]*>Independent case 1/);
  assert.match(html, /1\. Independent validation/);
  assert.match(html, /1\. Validation case/);
  assert.match(html, /No independent case/);
  assert.match(html, /Conditions checked by this task/);
  assert.match(html, /The reviewer identified no new scenarios/);
  for (const tab of ['acceptance', 'experiments', 'versions', 'process', 'overview'] as const)
    assert.doesNotMatch(render([], 'paused', true, run, tab), /Private|Route（Cold）|identified no new scenarios/);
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

test('case grades and the reviewer’s assessment remain separate on the overview', () => {
  const comparisons: Run['comparisons'] = Array.from({ length: 6 }, (_, i) => ({
    kind: i < 2 ? 'development' : 'validation', source: 'agent',
    check: { label: 'Task ' + i, prompt: 'Classify', expected: 'B', match: 'exact', purpose: 'Route' },
    original: { output: 'A', durationMs: 10, skillRead: null },
    candidate: { output: 'B', durationMs: 10, skillRead: true },
    originalVerdict: { status: 'fail', reason: 'A' },
    candidateVerdict: { status: 'pass', reason: 'B' },
  }));
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1200, updatedAt: 2000, status: 'completed', candidate: 1, notes: [], cases: [],
    conditions: Array.from({ length: 14 }, (_, i) => ({
      id: 'C' + i, requirement: 'Sort', description: 'Rule ' + i, method: 'Review',
      status: i < 12 ? 'passed' : 'unverified', reason: i < 12 ? 'OK' : 'Missing evidence',
    })),
    proofs: [],
  };
  const html = render([], 'ready', true, { comparisons, acceptance });
  for (const label of ['Starting version passed<b>0 / 6', 'Candidate passed<b>6 / 6', 'Conditions passed<b>12 / 14',
    'Public trials 2', 'Validation 4', 'Conditions to review 2', 'Missing evidence']) assert.ok(html.includes(label), label);
  comparisons[2].error = 'Interrupted';
  assert.match(render([], 'ready', true, { comparisons }), /Candidate passed<b>5 \/ 5/);
});

test('a packaging operation links to the reinstallation check and cannot open the first trial instead', () => {
  const html = render([{ at: 2000, role: 'candidate', text: 'Reinstalled',
    trace: { work: 'answer', operationId: 'smoke', caseNo: 1, stage: 'packaging', state: 'started' } }],
  'packaging', true, { comparisons: [{ kind: 'development', source: 'user',
    check: { label: 'Initial answer', prompt: 'Question', expected: 'A', match: 'exact', purpose: 'Example' },
  }] });
  assert.match(html, /View delivery/);
  assert.doesNotMatch(html, /Case 1 Initial answer/);
});

test('the main agent can explain an interrupted operation without counting a user pause as a failure', () => {
  const html = render([], 'paused', true, { steps: [{ tool: 'prepare_trial', summary: 'Trial',
    startedAt: 1200, endedAt: 8200, outcome: 'interrupted', understanding: 'Match routing rules',
    next: 'Compare the retained answers' }] });
  assert.match(html, /Match routing rules/);
  assert.match(html, /Compare the retained answers/);
  assert.match(html, /Interrupted/);
  assert.match(html, /7s/);
  assert.doesNotMatch(html, /Failed operations/);
});

test('an acceptance operation only exposes its own proof after completion', () => {
  const activity: Activity = { role: 'reviewer', at: 1600, text: 'Checking',
    trace: { operationId: 'review', work: 'acceptance', tool: 'verify_python', state: 'started' } };
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1200, updatedAt: 1900, status: 'completed', candidate: 1, notes: [], cases: [], conditions: [],
    proofs: ['review', 'other'].map(operationId => ({
      id: operationId, at: 1700, operationId, kind: 'verify_python', status: 'pass',
      summary: 'Calculation for ' + operationId, conditionIds: [], hasCheck: true,
    })),
  };
  const events: Activity[] = [activity, { ...activity, at: 2000, trace: { ...activity.trace, state: 'completed' } }];
  const html = render(events, 'ready', true, { acceptance }, 'process');
  assert.match(html, /Calculation for review/);
  assert.match(html, /Check and output/);
  assert.doesNotMatch(html, /Calculation for other/);
  assert.doesNotMatch(render(events, 'validating', true, { acceptance }), /Calculation for |Check and output/);
});
