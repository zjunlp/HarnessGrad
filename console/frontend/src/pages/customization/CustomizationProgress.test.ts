import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { ProcessTab } from './processView.ts';
import type { Activity, Comparison, Run, Stage } from '../../../../../customization/contract';
import type { Execution } from '../../../../../customization/src/project-contract';
import type { DeliveryReport } from '../../../../../customization/src/delivery-contract';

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
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {}, useNavigationGuard = () => {};';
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
    run, initialTab, onCreated() {}, control() {}, activate() {}, async sendMessage() {}, activating: false,
  }));
}

test('baseline and previous runs link directly to Customize Harness', () => {
  const html = render([], 'planning', true, { baselineId: 'base+1', parentId: 'previous' });
  assert.ok(html.includes('href="/domain.html?run=base%2B1"'));
  assert.ok(html.includes('href="/domain.html?run=previous"'));
});

test('history retains the actual target on process, overview and delivery screens', () => {
  const changes: Partial<Run> = { harness: 'opencode', harnessVersion: '2.5.0', usage: { calls: 1, input: 3, output: 5 } };
  for (const tab of ['process', 'overview', 'delivery'] as const) {
    const html = render([], 'ready', true, changes, tab);
    assert.match(html, /OpenCode 2\.5\.0/);
    assert.doesNotMatch(html, /Codex 2\.5\.0|Pi calls/);
    if (tab === 'delivery') assert.match(html, /Target harness OpenCode 2\.5\.0/);
    if (tab === 'overview') assert.match(html, /Customization model calls/);
  }
  assert.match(render([], 'planning', true, { harness: 'pi' }), /Pi test/);
  assert.match(render([], 'planning', true), /Codex test/);
});

test('DeepSeek Harness shows the recorded protocol throughout the run without inferring it for old records', () => {
  const run: Partial<Run> = { harness: 'deepseek-harness', harnessVersion: 'v1' };
  for (const tab of ['process', 'overview', 'delivery'] as const) {
    assert.match(render([], 'ready', true, { ...run, actorWireApi: 'openai-responses' }, tab), /DeepSeek Harness v1 · Responses/);
    assert.match(render([], 'ready', true, { ...run, actorWireApi: 'openai-completions' }, tab), /DeepSeek Harness v1 · Chat Completions/);
    assert.doesNotMatch(render([], 'ready', true, run, tab), /DeepSeek Harness v1 · (Responses|Chat)/);
  }
});

test('planner details distinguish requests, corrections, local compaction and missing usage from model calls', () => {
  const plannerMetrics = { requests: 7, requestBytes: 4500, retries: 2, failures: 2, cacheRead: 80, cacheWrite: 12,
    corrections: 3, compactions: 4, compactionFailures: 1, missingUsage: 1 };
  const html = render([], 'ready', true, { plannerMetrics, usage: { calls: 5, input: 120, output: 8 } }, 'overview');
  assert.match(html, /Customization total<\/th><td>—<\/td><td>5<\/td><td>120<\/td><td>8/);
  for (const value of ['Requests 7', 'Request bytes 4,500', 'Retries 2', 'Request failures 2', 'Cache read tokens 80',
    'Cache write tokens 12', 'Tool argument corrections 3', 'Local context compactions 4', 'Compaction failures 1',
    'Missing usage reports 1']) assert.ok(html.includes(value), value);
  assert.doesNotMatch(render([], 'ready', true, {}, 'overview'), /Customization model requests/);
});

test('answer usage is separate from the customization total and identifies incomplete request coverage', () => {
  const changes: Partial<Run> = { harness: 'opencode', usage: { calls: 1, input: 10, output: 13 } };
  const actorUsage = { input: 117, output: 25, attempts: 3, reportedAttempts: 2, requests: 5, reportedRequests: 4 };
  const html = render([], 'ready', true, { ...changes, actorUsage }, 'overview');
  assert.match(html, /Customization total<\/th><td>—<\/td><td>1<\/td><td>10<\/td><td>13/);
  assert.match(html, /Answer model · OpenCode/);
  for (const value of ['Input tokens 117', 'Output tokens 25', 'Attempts reporting usage 2/3',
    'Requests reporting usage 4/5', 'Partial usage', 'including failures', 'Reused answers are excluded']) {
    assert.ok(html.includes(value), value);
  }
  const full = render([], 'ready', true, { ...changes,
    actorUsage: { ...actorUsage, reportedAttempts: 3, reportedRequests: 5, output: 0 } }, 'overview');
  assert.doesNotMatch(full, /Partial usage/);
  assert.match(full, /Output tokens 0/);
  for (const usage of [undefined, { ...actorUsage, reportedAttempts: 0, reportedRequests: 0, input: 0, output: 0 }]) {
    const unknown = render([], 'ready', true, { ...changes, actorUsage: usage }, 'overview');
    assert.match(unknown, /Token usage not reported/);
    assert.doesNotMatch(unknown, /Input tokens 0|Output tokens 0/);
  }
});

test('messages are available during work and waiting, while prior versions keep the history and continuation link', () => {
  const conversation: NonNullable<Run['conversation']> = {
    revision: 2, previousRunId: 'v1+a', messages: [
      { id: '1', runId: 'v1+a', text: '<em>change</em>', state: 'applied', createdAt: 1, revision: 2 },
      { id: '2', runId: 'fixture', text: 'why?', state: 'answered', createdAt: 2, reply: 'Answer details' },
      { id: '3', runId: 'fixture', text: 'update', state: 'read', createdAt: 3 },
      { id: '4', runId: 'fixture', text: 'new', state: 'received', createdAt: 4 },
    ],
  };
  for (const stage of ['planning', 'queued', 'paused', 'waiting'] as const) {
    const html = render([], stage, true, { conversation, resumable: stage === 'paused' });
    for (const label of ['Requirements v2', 'Processing', 'Delivered', 'Applied', 'Answered', 'Answer details',
      'href="/domain.html?run=v1%2Ba"', '&lt;em&gt;change&lt;/em&gt;', 'id="customization-send"', 'Append text file'])
      assert.ok(html.includes(label), label);
    if (stage === 'paused') assert.match(html, /Processed after resume/);
    if (stage === 'waiting') assert.match(html, /Reply and continue/);
  }
  const completed = render([], 'ready', true, { conversation });
  assert.match(completed, /Refine requirements/);
  assert.doesNotMatch(completed, /id="customization-send"/);
  const continued = render([], 'waiting', true, {
    question: 'Original question', decision: 'clarify', conversation: { ...conversation, nextRunId: 'v3/b' },
  });
  assert.match(continued, /Continued in a new version/);
  assert.match(continued, /href="\/domain.html\?run=v3%2Fb"/);
  assert.match(continued, /Original question/);
  assert.doesNotMatch(continued, /customization-clarify|customization-send|Clarification needed|Needs your input/);
  conversation.messages[0].checkCriteria = true;
  const review = render([], 'waiting', true, { conversation });
  assert.match(review, /Review requirements and cases/);
  assert.doesNotMatch(review, /customization-send/);
});

test('completed packages link to the customization API', () => {
  const downloadUrl = '/api/customization/runs/fixture/download';
  assert.ok(render([], 'ready', true, { downloadUrl }).includes('href="' + downloadUrl + '"'));
  assert.doesNotMatch(render([], 'ready', true, { downloadUrl: '/api/other/download' }), /id="customization-download"/);
});

const trialPlan: NonNullable<Run['trialPlan']> = {
  rationale: 'Check ordering and preserve IDs',
  items: [
    { id: 'a', capability: 'Sort', purpose: 'Match sort order', evidence: 'Check adjacent pairs',
      category: 'routine', method: 'paired', count: 3 },
    { id: 'b', capability: 'IDs', purpose: 'Keep prefixes', evidence: 'Compare leading zeros',
      category: 'targeted', method: 'selected', count: 2, repeats: 2, reason: 'One ID was truncated' },
  ],
  progress: { planned: 5, measured: 2, remaining: 3, plannedCalls: 12, plannedRepeats: 4, measuredRepeats: 1,
    items: [
      { id: 'b', measured: 1, remaining: 1, measuredRepeats: 1, comparisons: [1] },
      { id: 'a', measured: 1, remaining: 2, measuredRepeats: 0, comparisons: [4] },
    ] },
};

const acceptancePlan: NonNullable<Run['acceptance']> = {
  id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed',
  notes: [], cases: [], proofs: [], conditions: [],
  casePlan: {
    rationale: 'Withheld rationale', stopReason: 'Withheld stopping reason',
    items: [{ id: 'hidden', capability: 'Withheld capability', purpose: 'Withheld purpose',
      evidence: 'Withheld evidence', category: 'trigger', method: 'selected', count: 4, reason: 'Withheld reason' }],
    progress: { planned: 4, measured: 0, remaining: 4, plannedCalls: 4, plannedRepeats: 0, measuredRepeats: 0,
      items: [{ id: 'hidden', measured: 0, remaining: 4, measuredRepeats: 0, comparisons: [2] }] },
  },
};

test('evaluation progress distinguishes groups, different inputs, repeat runs and estimated answer calls', () => {
  const html = render([], 'planning', true, { trialPlan });
  for (const label of ['Evaluation plan', 'Public trials', '2 groups', '2/5', 'Pending verification 3', 'Repeats counted 1/4',
    'Est. answer calls 12', 'Routine 3', 'Targeted 2', 'Paired comparison', 'Selected version only',
    'Check adjacent pairs', 'Compare leading zeros', 'Why added', 'One ID was truncated', 'Adjust tests in chat'])
    assert.ok(html.includes(label), label);
  assert.match(html, /Sort<[^]*?Inputs counted 1\/3[^]*?IDs<[^]*?Inputs counted 1\/2/);
  assert.equal(html.match(/id="customization-message"/g)?.length, 1);
  assert.doesNotMatch(render([], 'ready', true, { trialPlan }), /Adjust tests in chat/);
  assert.doesNotMatch(render([], 'planning', true), /customization-case-plans/);
  const noProgress = render([], 'ready', true, { trialPlan: { ...trialPlan, progress: undefined } });
  assert.match(noProgress, /No progress recorded/);
  assert.doesNotMatch(noProgress, /Pending verification 0|Conditions passed|text-ok/);
});

test('live and archived independent plans withhold all group data until release, even inside closed details', () => {
  const acceptance = acceptancePlan;
  const rounds = [{ at: 2, feedback: '', candidate: 1, acceptance, comparisons: [] }];
  for (const stage of ['validating', 'waiting', 'paused', 'cancelled', 'failed'] as const) {
    const html = render([], stage, true, { trialPlan, acceptance, rounds }, 'acceptance');
    assert.match(html, /Independent validation[^]*?0\/4[^]*?Pending verification 4[^]*?Scope withheld/);
    assert.doesNotMatch(html, /Withheld|Trigger 4|Conditions passed/);
  }
  assert.doesNotMatch(render([], 'ready', true, { acceptance: { ...acceptance, status: 'running' } }), /Withheld/);
  const released = render([], 'unchanged', true, { acceptance, rounds }, 'acceptance');
  assert.match(released, /Withheld rationale[^]*?Trigger 4[^]*?Withheld stopping reason[^]*?Withheld capability/);
  assert.equal(released.match(/Withheld evidence/g)?.length, 2);
  assert.doesNotMatch(released, /Scope withheld|Conditions passed/);
});

test('an empty independent plan records its stopping reason once and does not imply success', () => {
  const reason = 'All permitted inputs were used in public trials';
  const acceptance = { ...acceptancePlan, casePlan: { rationale: reason, stopReason: reason, items: [],
    progress: { planned: 0, measured: 0, remaining: 0, plannedCalls: 0, plannedRepeats: 0, measuredRepeats: 0 } } };
  const html = render([], 'ready', true, { acceptance });
  assert.match(html, /No inputs planned/);
  assert.doesNotMatch(html, /0\/0|Conditions passed|text-ok/);
  assert.equal(html.split(reason).length, 2);
  assert.ok(!render([], 'planning', true, { acceptance }).includes(reason));
});

test('selected-only cases skip the baseline and count extra repeats separately from case outcomes', () => {
  const row: Comparison = {
    kind: 'development', source: 'agent', candidateOnly: true,
    check: { label: 'Sort', prompt: 'B A', expected: 'A B', purpose: 'Sort', match: 'exact' },
    candidate: { output: 'A B', durationMs: 10, skillRead: true }, candidateVerdict: { status: 'pass', reason: 'Sorted' },
  };
  const comparisons = [{ ...row, repetitions: [
    { ...row, candidate: { ...row.candidate!, output: 'B A' }, candidateVerdict: { status: 'fail' as const, reason: 'Unsorted' } },
    { ...row, candidate: undefined, candidateVerdict: undefined },
  ] }];
  const result = render([], 'comparing', true, { comparisons }, 'experiments');
  assert.match(result, /Selected version only/);
  assert.doesNotMatch(result, /Before customization|Waiting for an answer|Pending|customization-original/);
  assert.match(result, /Same-input repeats 2[^]*?Failed 1[^]*?Repeat 1[^]*?Candidate Fail[^]*?Repeat 2[^]*?Not run/);
  const summary = render([], 'ready', true, { comparisons });
  assert.match(summary, /Public trials 1[^]*?Not planned 1[^]*?Passed 1/);
  assert.doesNotMatch(summary, /Failed 1|Not tested 1/);
  const privateCase = { ...comparisons[0], kind: 'validation' as const };
  assert.doesNotMatch(render([], 'paused', true, { comparisons: [privateCase] }, 'experiments'), /Same-input repeats|Selected version only/);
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
  assert.match(html, /New branches 0/);
  for (const tab of ['acceptance', 'experiments', 'versions', 'process', 'overview'] as const)
    assert.doesNotMatch(render([], 'paused', true, run, tab), /Private|Route（Cold）|New branches/);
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
  const coverage: Run['coverage'] = [{ requirement: 'Sort', source: 'goal', checks: [3, 4, 5],
    independent: [3, 4, 5], status: 'unverified' }];
  comparisons[5].kind = 'regression';
  const html = render([], 'ready', true, { comparisons, acceptance, coverage });
  for (const label of ['Conditions passed<b>12 / 14', 'Conditions failed<b>0', 'Conditions unresolved<b>2',
    'Public trials 2', 'Independent validation 3', 'Regression 1', 'Conditions to review 2', 'Missing evidence'])
    assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /6 \/ 6/);
  assert.match(html, /data-case-group="independent"[^]*?Failed 3[^]*?Passed 3/);
  comparisons[2].error = 'Interrupted';
  comparisons[3].candidate = undefined;
  comparisons[4].candidateVerdict = { status: 'fail', reason: 'Wrong' };
  const mixed = render([], 'ready', true, { comparisons, coverage });
  const group = mixed.match(/data-case-group="independent"[^]*?<\/tr>/)?.[0] ?? '';
  assert.match(group, /Failed 2[^]*?Unverified 1[^]*?Failed 1[^]*?Unverified 1[^]*?Not tested 1/);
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

const protocol: Run['protocol'] = {
  scenario: 'retained', basis: 'inferred', information: 'Private rule context',
  requirements: [{ id: 'R1', source: 'goal', quote: 'Private quote', comparison: 'Private comparison' }],
};
const rule = 'Private rule（Order）';
const format = 'Private rule（Whitespace）';
const reassessed: Comparison = {
  kind: 'validation', source: 'agent',
  check: { label: 'Private check', purpose: 'Private purpose', prompt: 'Private input', expected: 'AB\n',
    match: 'rubric', requestedMatch: 'exact', protocol, inputSource: 'user', requirements: [rule, format] },
  review: { status: 'accept', reason: 'Private review', covers: [rule, format],
    independentCoverage: [rule], novelCoverage: [format] },
  original: { output: 'BA', durationMs: 10, skillRead: false },
  candidate: { output: 'AB', durationMs: 20, skillRead: true },
  originalVerdict: { status: 'fail', reason: 'Private order error', findings: [
    { requirement: rule, status: 'fail', reason: 'Private order error' },
    { requirement: format, status: 'uncertain', reason: 'Private withdrawal' },
  ] },
  candidateVerdict: { status: 'uncertain', reason: 'Private withdrawal', findings: [
    { requirement: rule, status: 'pass', reason: 'Private order verified', evidence: { source: 'answer', lines: [1] } },
    { requirement: format, status: 'uncertain', reason: 'Private withdrawal', invalidCriterion: 'Private issue' },
  ] },
  reassessment: {
    original: { status: 'fail', reason: 'Private original grade' },
    candidate: { status: 'fail', reason: 'Private initial grade', difference: { position: 3, actual: 'EOF', expected: 'LF' } },
    outcome: 'invalid', affected: [format], reason: 'Private ruling',
  },
};

test('the report separates the proposed comparison, original grades and remaining scored requirements', () => {
  const snapshot = { protocol, comparisons: [reassessed] };
  const html = render([], 'ready', true, snapshot, 'experiments');
  for (const label of ['Shared evaluation protocol', 'Rules retained by the component', 'Inferred', 'Private quote',
    'Private comparison', 'Your input', 'Model-generated criteria', 'Graded by criteria', 'Independent coverage 1',
    'New branches 1', 'View original grades', 'Private initial grade', 'Private original grade',
    'First difference at character 3', 'EOF', 'LF', 'Invalid criterion', 'Affected requirements',
    'Private ruling', 'Effective grade', 'Grades by requirement', 'Private order verified', 'Private withdrawal',
    'Excluded from scoring', 'Improved']) assert.ok(html.includes(label), label);
  assert.match(html, /data-verdict="pass"/);
  assert.match(html, /Private rule（Order）<span[^>]*>Independent coverage/);
  assert.match(html, /Private rule（Whitespace）<span[^>]*>New branch/);
  assert.match(render([], 'ready', true, snapshot), /Failed 1[^]*?Passed 1/);
  const invalid = { ...reassessed, reassessment: { ...reassessed.reassessment!, affected: [] } };
  const overview = render([], 'ready', true, { comparisons: [invalid] });
  assert.equal(overview.match(/Excluded 1/g)?.length, 2);
  assert.doesNotMatch(overview, /Failed 1|Passed 1/);
});

test('validation details remain out of current and archived panels until both run and review are released', () => {
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1, notes: [], proofs: [], cases: [],
    conditions: [{ id: 'C1', requirement: 'Private requirement', description: 'Private condition',
      method: 'Private method', status: 'failed', reason: 'Private explanation' }],
  };
  for (const stage of ['validating', 'improving', 'packaging', 'paused', 'cancelled', 'waiting', 'failed', 'ready'] as const) {
    const space = stage === 'ready' ? { ...acceptance, status: 'running' as const } : acceptance;
    const data: Partial<Run> = {
      protocol, acceptance: space, comparisons: [reassessed],
      rounds: [{ at: 2, candidate: 1, feedback: 'Private feedback', acceptance: space, comparisons: [reassessed] }],
      delivery: { trials: [reassessed] }, conclusion: 'Private conclusion', limitations: ['Private limitation'],
    };
    for (const tab of ['overview', 'experiments', 'acceptance', 'delivery', 'versions', 'process'] as const)
      assert.doesNotMatch(render([], stage, true, data, tab), /Private|data-reassessment|First difference|Independent coverage|data-line-source/);
  }
  const legacy = { coverage: [{ requirement: 'Private legacy requirement', source: 'goal' as const, checks: [1],
    independent: [1], status: 'unverified' as const }] };
  assert.doesNotMatch(render([], 'paused', true, legacy, 'acceptance'), /Private/);
  assert.match(render([], 'unchanged', true, legacy, 'acceptance'), /Private legacy requirement/);
});

test('successful reinstall and trial replays never promote a review decision to a recommendation', () => {
  const data: Partial<Run> = { decision: 'review', restored: true, downloadUrl: '/api/customization/runs/fixture/download',
    delivery: { install: 'pass', smoke: 'pass', remove: 'pass' } };
  for (const tab of ['overview', 'delivery'] as const) {
    const html = render([], 'ready', true, data, tab);
    assert.match(html, /Reinstall verified/);
    assert.match(html, /Review before adopting/);
    assert.doesNotMatch(html, /Recommended for trial/);
  }
  const trial: Comparison = { kind: 'development', source: 'user', check: {
    label: 'Replay', purpose: 'Test', prompt: 'Sort', expected: 'AB', match: 'exact',
  } };
  const failure = render([], 'failed', true, { delivery: { smoke: 'fail', trial } }, 'delivery');
  assert.match(failure, /Delivery check failed/);
  assert.doesNotMatch(failure, /data-delivery-trial="1" data-status="fail"/);
});

test('a passing reinstall retains earlier failures and identifies reused samples without exposing a pending review', () => {
  const trial: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'Trial', prompt: 'Sort', expected: 'ab', purpose: 'Order', match: 'exact' },
    candidate: { output: 'ba', skillRead: true, durationMs: 1 },
    candidateVerdict: { status: 'fail', reason: 'First install was out of order' },
  };
  const delivery: Run['delivery'] = {
    install: 'pass', smoke: 'pass', remove: 'pass', packageSha256: 'new-content', environmentSha256: 'new-environment',
    assessment: { decision: 'recommend', conclusion: 'Before reinstall' },
    history: [
      { install: 'pass', smoke: 'uncertain', archiveSha256: 'old-archive' },
      { install: 'pass', smoke: 'fail', trials: [trial], reused: [{ sample: 1, from: 1 }], startedAt: 3, endedAt: 4 },
    ],
    reused: [{ sample: 1, from: 1 }],
  };
  const html = render([], 'ready', true, { delivery, decision: 'review', restored: true }, 'delivery');
  assert.match(html, /Review before adopting/);
  assert.match(html, /Latest attempt #3/);
  assert.match(html, /Earlier attempt #2[^]*?Failed[^]*?Replay 2/);
  assert.match(html, /Sample 1 reused the pass from attempt 1/);
  assert.match(html, /First install was out of order/);
  assert.match(html, /new-content[^]*?new-environment[^]*?old-archive/);
  assert.match(html, /Assessment before delivery checks[^]*?Before reinstall/);
  const pending = render([], 'paused', true, { delivery: {
    ...delivery, history: [{ trials: [{ ...trial, kind: 'validation' }] }],
  } }, 'delivery');
  assert.doesNotMatch(pending, /Before reinstall|First install was out of order/);
});

test('a shared requirement links independent evidence only to the condition it actually tested', () => {
  const data: Partial<Run> = {
    comparisons: [reassessed], selectedAttempt: 1,
    coverage: [{ source: 'goal', requirement: 'Private rule', checks: [1], independent: [1], status: 'unverified' }],
    acceptance: {
      id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1, notes: [], cases: [],
      conditions: ['Order', 'Whitespace'].map((description, i) => ({
        id: 'C' + i, requirement: 'Private rule', description, method: 'Observe', status: i ? 'unverified' : 'passed',
        proofIds: ['P1'],
      })),
      proofs: [{ id: 'P1', kind: 'comparison', at: 2, comparison: 1, conditionIds: ['C0', 'C1'],
        status: 'uncertain', summary: 'Initial result' }],
    },
  };
  const html = render([], 'ready', true, data, 'acceptance');
  assert.equal(html.match(/Independent case 1/g)?.length, 1);
  assert.match(html, /This condition · Passed<\/strong>Private order verified/);
  assert.match(html, /data-line-source="answer"[^]*?>AB<\/code>/);
  assert.match(html, /Criterion withdrawn from scoring/);
  assert.match(html, /Original case summary/);
});

test('unmeasured diagnostics stay outside the counts, recommendation and regrading actions', () => {
  const row: Comparison = {
    kind: 'development', source: 'agent',
    check: { label: 'Check the edge', prompt: 'Sort an empty list', expected: '[]', purpose: 'Empty input', match: 'exact' },
    original: { output: '[]', skillRead: false, durationMs: 3 }, originalVerdict: { status: 'pass', reason: 'Earlier answer' },
  };
  const unmeasuredProbes: Comparison[] = [row, { ...row, kind: 'validation', check: { ...row.check, label: 'Hidden probe' } }];
  const html = render([], 'ready', true, { unmeasuredProbes }, 'experiments');
  assert.match(html, /Supplementary diagnostics not measured 1[^]*?excluded from totals[^]*?Check the edge[^]*?Sort an empty list/);
  assert.doesNotMatch(html, /Hidden probe|customization-case-1|Regrade saved answers/);
  assert.doesNotMatch(render([], 'ready', true, { unmeasuredProbes }), /Check the edge|Passed 1|Hidden probe/);
});

test('an unresolved criterion preserves both original grades without counting them as confirmed failures', () => {
  const row: Comparison = {
    ...reassessed, reassessment: { ...reassessed.reassessment!, outcome: 'unresolved', affected: undefined },
    originalVerdict: reassessed.reassessment!.original, candidateVerdict: reassessed.reassessment!.candidate,
  };
  const html = render([], 'ready', true, { comparisons: [row] });
  assert.equal(html.match(/Unverified 1/g)?.length, 2);
  assert.doesNotMatch(html, /Failed 1/);
  const grades = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(grades, /Criterion unverified/);
  assert.match(grades, /Private initial grade/);
  assert.doesNotMatch(grades, /Effective grade|Both fail|data-verdict="fail"/);
});

test('line citations preserve the source, side and original numbering for current and prior grades', () => {
  const row: Comparison = {
    ...reassessed,
    check: { ...reassessed.check, expected: 'not cited\n  <expected>  \n' },
    original: { ...reassessed.original!, output: 'original first\noriginal second\noriginal third' },
    candidate: { ...reassessed.candidate!, output: 'candidate first\n\n  candidate third\n' },
    originalVerdict: { status: 'fail', reason: 'Wrong', evidence: { source: 'answer', lines: [2] } },
    candidateVerdict: { status: 'pass', reason: 'Verified', findings: [
      { requirement: rule, status: 'pass', reason: 'Ordered', evidence: { source: 'answer', lines: [1, 3] } },
      { requirement: format, status: 'pass', reason: 'Complete', evidence: { source: 'answer', lines: [3, 4] } },
    ] },
    reassessment: {
      outcome: 'confirmed', reason: 'Criterion checked',
      original: { status: 'fail', reason: 'Wrong', evidence: { source: 'answer', lines: [1, 3] } },
      candidate: { status: 'uncertain', reason: 'Disputed', findings: [
        { requirement: rule, status: 'uncertain', reason: 'Check criterion', evidence: { source: 'expected', lines: [2] } },
      ] },
    },
  };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  const excerpts = html.match(/<details[^>]+data-line-source="[^"]+"[^>]*>[^]*?<\/details>/g) ?? [];
  assert.equal(excerpts.length, 5);
  assert.match(excerpts[0], /Line 1<[^]*?>original first<\/code><\/li><li[^]*?Line 3<[^]*?>original third<\/code>/);
  assert.doesNotMatch(excerpts[0], /original second|candidate/);
  assert.match(excerpts[1], /data-line-source="expected"[^]*?Line 2<[^]*?>  &lt;expected&gt;  <\/code>/);
  assert.doesNotMatch(excerpts[1], /not cited|candidate|original/);
  assert.match(excerpts[2], /Line 2<[^]*?>original second<\/code>/);
  assert.match(excerpts[3], /Line 1<[^]*?>candidate first<\/code><\/li><li[^]*?Line 3<[^]*?>  candidate third<\/code>/);
  assert.doesNotMatch(excerpts[3], /Line 2|original|expected/);
  assert.match(excerpts[4], /Line 4<[^]*?><\/code>/);
  const stale = { ...row, candidateVerdict: { ...row.candidateVerdict!, evidence: { source: 'answer' as const, lines: [0, 5] } } };
  const invalid = render([], 'ready', true, { comparisons: [stale] }, 'experiments');
  assert.equal(invalid.match(/Line unavailable/g)?.length, 2);
});

test('run metadata shows the two recorded thinking levels and leaves older records unspecified', () => {
  const models = { planner: 'customizer', actor: 'answerer', mode: 'live' as const };
  const html = render([], 'ready', true, { ...models, plannerThinkingLevel: 'max', actorThinkingLevel: 'off' });
  assert.match(html, /Customization customizer \(Thinking Maximum/);
  assert.match(html, /Answers answerer \(Thinking Off/);
  assert.doesNotMatch(render([], 'ready', true, models), /Thinking/);
  const partial = render([], 'ready', true, { ...models, actorThinkingLevel: 'default' });
  assert.match(partial, /Answers answerer \(Thinking Default/);
  assert.doesNotMatch(partial, /customizer \(Thinking/);
});

const criterion = { id: 'size', requirement: 'Short answer', kind: 'python' as const };
const metric = { direction: 'lower' as const, name: 'Answer length', unit: 'characters' };
const graded: Comparison = {
  kind: 'development', source: 'user',
  check: { label: 'Brief', prompt: 'Reply briefly', purpose: '', expected: '', match: 'rubric' },
  grading: { version: 'g1', status: 'validated', explicit: true, methods: [criterion],
    checks: [{ name: 'Short sample', expected: { size: 'pass' }, actual: { size: 'pass' }, passed: true }] },
  original: { output: 'Four', durationMs: 2, skillRead: false },
  candidate: { output: 'OK', durationMs: 1, skillRead: true },
  originalVerdict: { status: 'fail', reason: 'Too long', findings: [
    { ...criterion, status: 'fail', reason: 'Four characters', metric: { ...metric, value: 4 } },
  ] },
  candidateVerdict: { status: 'pass', reason: 'Short', findings: [
    { ...criterion, status: 'pass', reason: 'Two characters', metric: { ...metric, value: 2 } },
  ], initialFindings: [{ ...criterion, status: 'uncertain', reason: 'Recheck limit' }] },
  revisions: [{ at: 2, status: 'applied', reason: 'Threshold corrected' }],
};

test('the selected public case links validation, observed deltas, regrading and repeat uncertainty', () => {
  const contrasts: Run['contrasts'] = [{ candidate: 1, report: { control: 0, changes: [], checks: [{
    example: 1, before: [], after: [], outcome: 'gain',
    repeats: { bothPass: 1, bothFail: 0, gain: 1, loss: 0, unresolved: 1, varied: true, scoringConflict: false, metrics: [
      { ...metric, id: 'size', count: 2, unresolved: 1, meanDelta: -1, minDelta: -2, maxDelta: 0, sdDelta: 1.41421356 },
      { ...metric, id: 'sparse', count: 1, unresolved: 2, meanDelta: 0 },
    ] },
  }] } }];
  const html = render([], 'ready', true, { comparisons: [graded], contrasts }, 'experiments');
  for (const label of ['Scoring methods 1', 'Validation checks passed 1/1', 'Short sample', 'Initial findings',
    'Recheck limit', 'Regrading history 1', 'Threshold corrected', '4 → 2 characters', 'Change -2 characters',
    'Regrade saved answers', 'The original run and recommendation stay unchanged', 'Valid pairs 2', 'Mean -1',
    'Range -2 – 0', 'Sample SD 1.41421', 'Too few pairs to estimate variation.', 'Lower is better'])
    assert.ok(html.includes(label), label);
  assert.equal(html.match(/Sample SD/g)?.length, 1);
  for (const kind of ['validation', 'ablation', 'regression'] as const)
    assert.doesNotMatch(render([], 'ready', true, { comparisons: [{ ...graded, kind }] }, 'experiments'), /Regrade saved answers/);
  const withheld = { comparisons: [{ ...graded, kind: 'validation' as const }], contrasts };
  for (const stage of ['paused', 'validating', 'cancelled', 'failed'] as const)
    assert.doesNotMatch(render([], stage, true, withheld, 'experiments'),
      /Short sample|Answer length|Short answer|Threshold corrected|Repeat.*differences|Regrade saved answers/);
});

test('an unresolved grading dispute or failed control does not display a measured improvement', () => {
  const unverified: Comparison[] = [
    { ...graded, revisions: [{ at: 2, status: 'unresolved', reason: 'Outstanding issue' }] },
    { ...graded, grading: { ...graded.grading!, status: 'invalid', reason: 'Control failed' } },
  ];
  for (const row of unverified) {
    const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
    assert.match(html, /Unverified/);
    assert.doesNotMatch(html, /data-metric=|>Improved</);
  }
  const failed = render([], 'failed', true, { comparisons: [unverified[1]] }, 'experiments');
  assert.match(failed, /Invalid method[^]*?Control failed/);
  assert.doesNotMatch(failed, /Regrade saved answers|Threshold corrected/);
});

test('separate manual reports survive a reload without replacing the historical grade or leaking to other cases', () => {
  const history = {
    id: 1, at: 1, comparison: 1, priorVersion: 'g1', reason: 'Changed length rule',
    grading: { ...graded.grading!, version: 'g2' },
    candidateVerdict: { ...graded.originalVerdict!, reason: 'Saved comparison failed' },
  };
  const data = { comparisons: [graded], manualRegrades: [history, { ...history, id: 2, comparison: 2, reason: 'Unrelated plan' }] };
  const html = render([], 'ready', true, data, 'experiments');
  assert.match(html, /Manual regrade #1[^]*?Changed length rule[^]*?Original scoring version[^]*?g1[^]*?g2/);
  assert.match(html, /Two characters[^]*?Saved comparison failed/);
  assert.doesNotMatch(html, /Unrelated plan/);
  assert.match(render([], 'ready', true, data), /Failed 1[^]*?Passed 1/);
  for (const stage of ['paused', 'failed', 'validating'] as const)
    assert.doesNotMatch(render([], stage, true, data, 'experiments'), /Changed length rule|Saved comparison failed/);
  assert.doesNotMatch(render([], 'ready', true, { ...data, comparisons: [reassessed] }, 'experiments'), /Changed length rule/);
});

test('file-specific model evidence cites the requested artifact and never substitutes the chat response', () => {
  const path = 'result.txt';
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { ...graded.check, fileTask: { inputs: {}, outputs: { [path]: 'expected' } } },
    candidate: { output: 'chat text', durationMs: 4, skillRead: true, artifacts: { [path]: 'file evidence', hidden: 'private extra' } },
    candidateVerdict: { status: 'pass', reason: 'Accepted', findings: [path, 'hidden'].map(file => ({
      kind: 'model', path: file, status: 'pass', requirement: 'Output', reason: 'OK', evidence: { source: 'answer', lines: [1] },
    })) },
  };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(html, /Line 1<[^]*?>file evidence<\/code>/);
  assert.match(html, /Line unavailable/);
  assert.doesNotMatch(html, /private extra|>chat text<\/code>/);
});

const execution: Execution = {
  id: 'answer-1', scope: 'development', side: 'candidate', task: 'Sort IDs',
  at: 1100, revision: 1, status: 'completed', version: 'version-1',
  input: 'input-1', environment: 'test', components: 'skills-1',
};

test('a candidate answer is visible before its baseline and before grading across every tab', () => {
  const row: Comparison = {
    kind: 'development', source: 'agent', check: { ...graded.check, fileTask: { inputs: {}, outputs: { 'ids.csv': 'A' } } },
    candidate: { output: '', artifacts: { 'ids.csv': 'A' }, durationMs: 1, skillRead: false },
    executionIds: { candidate: execution.id, original: 'baseline' },
  };
  const changes: Partial<Run> = {
    trialPlan: { ...trialPlan, progress: { planned: 2, plannedCalls: 5, plannedRepeats: 1, measuredRepeats: 0, measured: 0, remaining: 2 } },
    selectedAttempt: 1, comparisons: [row], executionHistory: [execution,
      { ...execution, side: 'original', id: 'baseline', status: 'running' }],
  };
  for (const tab of ['overview', 'process', 'experiments', 'diagnosis', 'acceptance', 'versions', 'delivery'] as const) {
    const html = render([], 'comparing', true, changes, tab);
    assert.match(html, /Est. answer calls 5/);
    assert.match(html, /Starting version 0\/1[^]*?Running 1[^]*?Revision 1 1\/1/);
    assert.doesNotMatch(html, /Not tested 1|No answer recorded|Missing file|No matching public answer|[0-9]+ missing|Passed among graded/);
    if (tab === 'experiments') assert.match(html, /Candidate answered · awaiting baseline/);
  }
});

test('diagnostics group linked attempts only, suppress nested errors and preserve separate tool failures', () => {
  const failed: Execution = {
    ...execution, operationId: 'action', status: 'failed', reason: 'Clock interrupted', failureOrigin: 'platform',
    trace: { source: 'pi', capture: 'partial', gaps: ['No raw output'], reads: [{ component: 'timezone', status: 'notObserved' }],
      calls: [{ id: 1, kind: 'python', status: 'failed', command: 'python3', exitCode: 1, line: 3,
        issue: 'MissingTimezone', component: 'timezone', entry: 'scripts/time.py' }] },
  };
  const restored: Execution = { ...execution, id: 'second', retryOf: failed.id,
    receipt: { operationId: 'task-op', sessionId: 'session', attemptId: 'second', requestDigest: 'req',
      evidenceDigest: 'evidence', version: 'v1', complete: true, cleanupPending: false } };
  const changes: Partial<Run> = { executionHistory: [failed, restored,
    { ...failed, id: 'unrelated', operationId: undefined, status: 'completed', reason: undefined },
    { ...failed, id: 'private', scope: 'validation', task: 'Private validation', reason: 'Private reason' }],
    steps: [{ tool: 'prepare_trial', id: 'parent', startedAt: 1, summary: 'Prepare', outcome: 'error' }],
  };
  const activities: Activity[] = [
    { at: 1100, role: 'candidate', text: 'Attempt failed', trace: { operationId: 'action', stepId: 'parent', state: 'failed' } },
    { at: 1101, role: 'candidate', text: 'Request failed', trace: { operationId: 'child', parentId: 'action', state: 'failed' } },
  ];
  const html = render(activities, 'improving', true, changes, 'diagnosis');
  assert.match(html, /All issues 2[^]*?Unresolved 1[^]*?Recovered 1/);
  assert.match(html, /First attempt[^]*?Clock interrupted[^]*?Retry 1[^]*?Workspace evidence complete/);
  assert.match(html, /Partial call history 1[^]*?No raw output[^]*?Not observed/);
  assert.match(html, /timezone\/scripts\/time.py#3/);
  assert.doesNotMatch(html, /Private validation|Private reason/);
  const continuing = render([], 'improving', true, { executionHistory: [failed, { ...restored, status: 'running' }] }, 'diagnosis');
  assert.match(continuing, /In progress 1/);
  assert.doesNotMatch(continuing, /Recovered 1/);
  const separate = render([], 'improving', true, { executionHistory: [failed, { ...restored, version: 'other' }] }, 'diagnosis');
  assert.match(separate, /Unresolved 1/);
  assert.doesNotMatch(separate, /Recovered 1/);
  const privateHistory = render([], 'ready', true, { executionHistory: [{ ...failed, scope: 'validation' }] }, 'experiments');
  assert.doesNotMatch(privateHistory, /MissingTimezone|No raw output|scripts\/time.py/);
});

test('request failures are grouped by their own answer attempt, independently of the final run status', () => {
  const changes: Partial<Run> = { executionHistory: [{ ...execution, operationId: 'attempt' }] };
  const events: Activity[] = [
    { at: 1100, role: 'candidate', text: 'Start', trace: { operationId: 'attempt', state: 'started' } },
    { at: 1101, role: 'candidate', text: 'First', trace: { operationId: 'one', parentId: 'attempt', request: 1, state: 'failed' } },
    { at: 1102, role: 'candidate', text: 'Second', trace: { operationId: 'two', parentId: 'attempt', request: 2, state: 'failed' } },
    { at: 1103, role: 'candidate', text: 'Third', trace: { operationId: 'three', parentId: 'attempt', request: 3, state: 'completed' } },
    { at: 1104, role: 'candidate', text: 'Done', trace: { operationId: 'attempt', state: 'completed' } },
  ];
  const html = render(events, 'failed', true, { ...changes, error: 'Delivery failed' }, 'diagnosis');
  assert.match(html, /All issues 2[^]*?Blocked 1[^]*?Recovered 1/);
  assert.match(html, /Failed model requests 2/);
  assert.doesNotMatch(html, /Unresolved 1/);
  const waiting = render([], 'waiting', true, { question: 'Choose a time zone' }, 'diagnosis');
  assert.match(waiting, /Needs your input 1[^]*?Choose a time zone/);
});

test('controls and per-condition changes retain their own scope, including a passing but non-discriminating case', () => {
  const acceptance: Run['acceptance'] = {
    ...acceptancePlan, casePlan: undefined,
    basis: { at: 1100, purpose: 'final', conditions: ['Order'], objectives: ['Sort stations'], tradeoffs: [] },
    conditions: [{ id: 'C1', method: 'Compare IDs', requirement: 'Sort', description: 'Station order', status: 'passed',
      comparison: { fixed: [1], regressed: [2], unchanged: [], unknown: [] },
      contrasts: [{ comparison: 1, status: 'indistinguishable' }, { comparison: 2, status: 'joint' }] }],
  };
  const comparisons: Comparison[] = [
    { ...graded, usedInReview: [2], kind: 'validation', grading: { ...graded.grading!,
      methods: [{ ...criterion, reads: ['artifacts:table.csv'] }],
      checks: [{ ...graded.grading!.checks[0], source: 'reviewer', triggered: ['order', 'scale'], joint: true }] } },
    { ...graded, kind: 'validation' },
  ];
  const changes = { comparisons, acceptance };
  const html = render([], 'ready', true, changes, 'acceptance');
  assert.match(html, /Final review[^]*?Sort stations/);
  assert.match(html, /Fixed[^]*?Case 1[^]*?Regressed[^]*?Case 2/);
  assert.match(html, /Correct and faulty behaviors look identical[^]*?Joint check only/);
  assert.match(render([], 'ready', true, changes), /Limits of the control checks 1[^]*?Station order/);
  const results = render([], 'ready', true, changes, 'experiments');
  assert.match(results, /Regression only[^]*?Prior review rounds 2/);
  assert.match(results, /Accessible evidence[^]*?artifacts:table.csv[^]*?Reviewer control[^]*?order, scale[^]*?Joint check/);
  for (const tab of ['overview', 'experiments', 'acceptance', 'diagnosis'] as const)
    assert.doesNotMatch(render([], 'paused', true, changes, tab), /Station order|Sort stations|Joint check|artifacts:table.csv/);
});

test('business replay and actual tool verification are separate, with explicit export choices and no silent fallback', () => {
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const permissions = { status: 'uncertain' as const, detail: 'No permission probe' };
  const tools = { status: 'fail' as const, detail: 'Tool returned wrong file' };
  const report: DeliveryReport = {
    format: 'lightweight', target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
    formats: [{ format: 'lightweight', available: true, reason: 'External Python' },
      { format: 'environment', available: false, reason: 'No runtime rights' },
      { format: 'standalone', available: false, reason: 'No redistribution rights' }],
    build: pass, install: pass, remove: pass, permissions, tools, task: pass, terminal: pass,
    entries: [{ component: 'ids', entry: 'scripts/main.py', kind: 'python', tool: tools, permissions }],
  };
  const failure = render([], 'failed', true, { delivery: { report } }, 'delivery');
  assert.match(failure, /Delivery check failed/);
  assert.match(failure, /data-check="tools" data-status="fail"[^]*?data-check="task" data-status="pass"/);
  assert.match(failure, /Tool returned wrong file[^]*?ids\/scripts\/main.py/);
  assert.match(failure, /download\?format=report/);
  assert.doesNotMatch(failure, /format=lightweight|Reinstall verified/);
  const prepared = render([], 'ready', true, {
    downloadUrl: '/api/customization/runs/fixture/download?projectId=a%2Bb',
    delivery: { report: { ...report, tools: pass, entries: [] } },
  }, 'delivery');
  assert.match(prepared, /projectId=a%2Bb&amp;format=lightweight/);
  assert.match(prepared, /projectId=a%2Bb&amp;format=report/);
  assert.match(prepared, /No runtime rights[^]*?No redistribution rights/);
  assert.doesNotMatch(prepared, /format=environment|format=standalone|Reinstall verified/);
});
