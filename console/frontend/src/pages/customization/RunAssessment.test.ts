import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Run } from '../../../../../customization/contract';
import type { Assessment } from '../../../../../customization/src/decision-contract';
import type { Execution } from '../../../../../customization/src/project-contract';

const { module: { RunAssessment, ExecutionHistory } } = await runnerImport<typeof import('./RunAssessment')>(
  fileURLToPath(new URL('./RunAssessment.tsx', import.meta.url)), {
    plugins: [{
      name: 'assessment-ssr',
      load(id) {
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
      },
    }],
  },
);

const run: Run = {
  id: 'fixture', goal: 'Route parcels', title: 'Example', stage: 'ready', mode: 'offline',
  createdAt: 1, updatedAt: 2, harnessVersion: 'test', planner: 'fixture', actor: 'fixture', activities: [],
};
const assessment: Assessment = {
  fulfillment: 'unmet', comparison: 'mixed', gains: 3, losses: 1,
  contribution: 'observed', scope: 'joint',
};
function render(patch: Partial<Run>) {
  return renderToStaticMarkup(createElement(RunAssessment, { run: { ...run, ...patch } }));
}

test('fulfillment, overlapping task counts and component use are independent of the adoption decision', () => {
  const html = render({ assessment, restored: true });
  for (const label of ['Unmet', 'Both gains and losses', 'Tasks with gains 3',
    'Tasks with losses 1', 'A task can appear in both counts', 'Several components changed together',
    'A changed component was accessed', 'Its effect remains uncertain']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /4 tasks|Recommended|Reinstall verified/);
});

test('fulfillment of each version and missing evidence are distinct from gains', () => {
  const a: Assessment = { ...assessment, baseline: 'unverified', fulfillment: 'met', comparison: 'notCompared',
    gains: 0, losses: 0, contribution: 'notCompared', gaps: ['Missing baseline', 'No paired task', 'Missing baseline'] };
  const html = render({ selectedAttempt: 2, assessment: a });
  assert.match(html, /Starting version[^]*?Unverified[^]*?Revision 2[^]*?Met[^]*?Not compared/);
  assert.match(html, /Evidence gaps[^]*?Missing baseline[^]*?Other gaps 1[^]*?No paired task/);
  assert.equal(html.match(/Missing baseline/g)?.length, 1);
  assert.doesNotMatch(html, /Gains observed|No change in results|Tasks with losses/);
  const only = render({ baselineId: 'earlier', stage: 'unchanged', assessment: a });
  assert.match(only, /Baseline[^]*?Met/);
  assert.doesNotMatch(only, /Candidate|Unverified|Comparison/);
});

test('only recorded assessments are reported and original-only runs show fulfillment alone', () => {
  assert.equal(render({ restored: true }), '');
  const original: Assessment = {
    fulfillment: 'met', comparison: 'notCompared', contribution: 'notCompared', gains: 0, losses: 0,
  };
  const html = render({ stage: 'unchanged', assessment: original });
  assert.match(html, />Met</);
  assert.doesNotMatch(html, /Comparison|Component use|Tasks with|Not compared/);
  const trial = render({ assessment: { ...assessment, fulfillment: 'notAssessed', comparison: 'repeat',
    contribution: 'unchanged', scope: 'sourceOnly' } });
  assert.match(trial, /Not assessed/);
  assert.match(trial, /Repeat with unchanged content/);
  assert.match(trial, /Only the source changed/);
  assert.doesNotMatch(trial, /Gains observed|Tasks with gains/);
});

test('inconclusive results and ties remain distinct even with zero changes', () => {
  const value: Assessment = {
    ...assessment, fulfillment: 'unverified', comparison: 'inconclusive', gains: 0,
    losses: 0, contribution: 'unverified', scope: 'single',
  };
  const html = render({ assessment: value });
  assert.match(html, /Unverified/);
  assert.match(html, /Inconclusive/);
  assert.doesNotMatch(html, /Unmet|No change in results|A changed component was accessed/);
  const tie = render({ assessment: { ...value, comparison: 'tie' } });
  assert.match(tie, /No change in results/);
  assert.doesNotMatch(tie, /Inconclusive|appear in both counts/);
});

test('the fault report shows both grades, other inputs and missing controls without certifying a fix', () => {
  const a: Assessment = { ...assessment, reportedFailure: { caseId: 'fault', original: 'fail', candidate: 'pass',
    comparable: true, otherInputsBothPassed: 0 }, publicGains: 3, publicPairs: 4, unpaired: 7, unverifiedPairs: 1 };
  const html = render({ assessment: a });
  assert.match(html, /Reported failure[^]*?fault[^]*?first answer Failed[^]*?first answer Passed[^]*?Other inputs passed by both versions 0/);
  assert.doesNotMatch(html, /Fix verified|independent gains/);
  assert.match(html, /Tasks with gains 3[^]*?Public cases with gains 3\/4/);
  assert.match(html, /Outside comparison[^]*?Single-version tasks 7[^]*?Unverified pairs 1/);
  const missing = render({ assessment: { ...a, reportedFailure: { ...a.reportedFailure!, candidate: 'missing',
    comparable: false, otherInputsBothPassed: 2 }, unpaired: undefined, unverifiedPairs: undefined } });
  assert.match(missing, /No answer[^]*?No comparable pair[^]*?Other inputs passed by both versions 2/);
  assert.doesNotMatch(missing, /Outside comparison|Single-version tasks|Unverified pairs/);
});

test('the aggregate assessment remains private while the run or its acceptance review is open', () => {
  for (const stage of ['validating', 'paused', 'failed', 'cancelled', 'waiting', 'packaging'] as const)
    assert.equal(render({ stage, assessment }), '');
  const acceptance: Run['acceptance'] = {
    id: 'review', candidate: 1, status: 'running', startedAt: 1, updatedAt: 2,
    cases: [], conditions: [], proofs: [], notes: [],
  };
  assert.equal(render({ assessment, acceptance }), '');
  assert.match(render({ assessment, acceptance: { ...acceptance, status: 'completed' } }), /Run assessment/);
});

test('paired first-answer means distinguish observations, locked objectives and missing trade-off evidence', () => {
  const measured: Assessment = { ...assessment, efficiency: [
    { metric: 'durationMs', role: 'objective', scope: 'commission', target: '10%', status: 'met', pairs: 2, missing: 0,
      before: 240, after: 180, delta: -60 },
    { metric: 'requests', role: 'observation', scope: 'commission', status: 'observed', pairs: 1, missing: 1,
      before: 2, after: 2.5, delta: 0.5 },
  ] };
  const html = render({ assessment: measured });
  assert.match(html, /Paired first answers[^]*?Duration \(ms\)[^]*?240 → 180 \(-60\)[^]*?Objective · Reduce by at least 10%[^]*?Met/);
  assert.match(html, /Pairs in scope 2[^]*?Model requests[^]*?2 → 2.5 \(\+0.5\)[^]*?Observation only[^]*?Missing pairs 1/);
  const unknown = render({ assessment: { ...assessment, efficiency: [
    { metric: 'requests', scope: 'commission', role: 'tradeoff', target: '1', status: 'unverified', pairs: 0, missing: 3 },
  ] } });
  assert.match(unknown, /Trade-off · Increase by at most 1[^]*?Unverified[^]*?Pairs in scope 0[^]*?Missing pairs 3/);
  assert.doesNotMatch(unknown, /0 → 0|NaN|undefined/);
  assert.equal(render({ stage: 'paused', assessment: measured }), '');
});

test('single-side measurements show the actual statistic, misses and missing attempts separately', () => {
  const html = render({ assessment: { ...assessment, efficiency: [
    { metric: 'durationMs', scope: 'commission', role: 'objective', target: '1 s', comparison: 'selected',
      statistic: 'each', side: 'candidate', status: 'unmet', pairs: 0, selected: 1240, samples: 3,
      missing: 1, violations: 2 },
    { metric: 'durationMs', scope: 'commission', role: 'objective', target: '2 s', comparison: 'selected',
      statistic: 'percentile', percentile: 95, side: 'candidate', status: 'met', pairs: 0, selected: 900,
      samples: 4, missing: 0 },
  ] } });
  assert.match(html, /Every answer, including repeats[^]*?Highest 1,240[^]*?Violations 2[^]*?At most 1 s[^]*?Missing measurements 1/);
  assert.match(html, /P95[^]*?900[^]*?At most 2 s/);
  assert.doesNotMatch(html, /mean|Paired first answers|Reduce by/);
});

function history(patch: Partial<Run>) {
  return renderToStaticMarkup(createElement(ExecutionHistory, { run: { ...run, ...patch } }));
}

const task = {
  task: 'Route a parcel', side: 'original' as const, scope: 'development' as const, revision: 0,
  version: 'a'.repeat(64), input: '1'.repeat(64), components: '2'.repeat(64), environment: '3'.repeat(64),
};

test('execution history retains every attempt while distinguishing interruptions, failed executions and reuse', () => {
  assert.equal(history({}), '');
  assert.equal(history({ executionHistory: [] }), '');
  const candidate = { ...task, side: 'candidate' as const, revision: 2, version: 'b'.repeat(64) };
  const executionHistory: Execution[] = [
    { ...task, id: '1', status: 'interrupted', at: 100, endedAt: 105, reason: 'Paused by user' },
    { ...task, id: '2', revision: 1, status: 'completed', at: 200, endedAt: 2200 },
    { ...task, id: '3', status: 'reused', at: 2400, endedAt: 2420,
      reusedFrom: { runId: 'prior+run', id: 'source-id' }, grading: '4'.repeat(64), answerDigest: '5'.repeat(64) },
    { ...candidate, id: '4', status: 'failed', at: 2500, reason: '<fixture> failed' },
    { ...candidate, id: '5', status: 'running', at: 2600 },
  ];
  const html = history({ stage: 'comparing', executionHistory });
  for (const label of ['Answer execution history 5', 'Execution failed 1', 'Interrupted 1', 'Reused answer 1',
    'Original', 'Customized', 'Paused by user', 'Completed', 'Running', '5 ms', '2s', 'Route a parcel',
    'Requirements v1', 'Requirements v2', 'Public trial', task.version, candidate.version, task.components, task.environment, task.input,
    '4'.repeat(64), '5'.repeat(64), 'href="/domain.html?run=prior%2Brun"', 'source-id', '&lt;fixture&gt; failed'])
    assert.ok(html.includes(label), label);
  assert.match(html, /Version <code>b{12}<\/code>/);
  assert.doesNotMatch(html, /20 ms|<fixture>|Passed|Tasks with gains/);
  assert.deepEqual([...html.matchAll(/data-execution-status="([^"]+)"/g)].map(match => match[1]),
    executionHistory.map(event => event.status));
});

test('execution history shows only the runtimes in the dependency lock', () => {
  const renderLock = (dependencies: Execution['dependencies']) =>
    history({ executionHistory: [{ ...task, id: 'locked', status: 'completed', at: 100, dependencies }] });
  const lock = { format: 1, sha256: '6'.repeat(64), components: [] };
  const node = { version: '22.17.0', sha256: '7'.repeat(64) };
  const python = { entry: 'python3', version: '3.13.2', sha256: '8'.repeat(64) };
  const js = { name: 'router', entries: ['scripts/route.mjs'], packages: [] };
  const py = { name: 'parser', entries: [], packages: [{ name: 'lxml', version: '5.3.1', sha256: '9'.repeat(64) }] };
  const nodeOnly = renderLock({ ...lock, node, components: [js] });
  assert.match(nodeOnly, /Locked dependencies · Node\.js 22\.17\.0[^]*?6{64}[^]*?scripts\/route\.mjs/);
  assert.doesNotMatch(nodeOnly, /Python/);
  const pythonOnly = renderLock({ ...lock, python, components: [py] });
  assert.match(pythonOnly, /Locked dependencies · Python 3\.13\.2[^]*?parser[^]*?lxml 5\.3\.1[^]*?9{64}/);
  assert.doesNotMatch(pythonOnly, /Node\.js/);
  assert.match(renderLock({ ...lock, python, node, components: [py, js] }), /Python 3\.13\.2 · Node\.js 22\.17\.0/);
  for (const empty of [undefined, lock, { ...lock, components: [{ name: 'instructions', entries: [], packages: [] }] }])
    assert.doesNotMatch(renderLock(empty), /Locked dependencies|Python|Node\.js|undefined/);
});

test('private execution attempts stay out of counts and collapsed details until release, and unconfirmed files stay hidden', () => {
  const original: Execution = {
    ...task, id: 'public', status: 'failed', at: 50, unconfirmed: { artifacts: { 'secret.txt': 'secret output' } },
  };
  const validation: Execution = {
    ...original, id: 'private-id', scope: 'validation', task: 'private check', reason: 'private reason',
  };
  const executionHistory = [original, validation];
  assert.equal(history({ stage: 'paused', executionHistory: [validation] }), '');
  for (const stage of ['validating', 'paused', 'waiting', 'failed', 'cancelled'] as const) {
    const html = history({ stage, executionHistory });
    assert.match(html, /Answer execution history 1/);
    assert.doesNotMatch(html, /private|secret|Execution failed 2/);
  }
  const html = history({ executionHistory });
  assert.match(html, /Answer execution history 2/);
  assert.match(html, /private check/);
  assert.doesNotMatch(html, /secret/);
});
