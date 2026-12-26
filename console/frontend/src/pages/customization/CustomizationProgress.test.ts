import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { ProcessTab } from './processView.ts';
import type { Activity, Comparison, PublicObservation, Run, Stage } from '../../../../../customization/contract';
import type { Execution } from '../../../../../customization/src/project-contract';
import type { DeliveryReport } from '../../../../../customization/src/delivery-contract';
import type { FieldReport } from '../../../../../customization/src/field/types';

const importView = (language: 'en' | 'zh') => runnerImport<typeof import('./CustomizationRun')>(
  fileURLToPath(new URL('./CustomizationRun.tsx', import.meta.url)), {
    plugins: [{
      name: 'customization-ssr',
      enforce: 'pre',
      resolveId(id, importer) {
        if (id === '../../core/resources' && importer?.endsWith('/DeliveryWorkbench.tsx')) return '\0workbench-status';
        if (id.endsWith('.css')) return '\0test-css';
      },
      load(id) {
        if (id === '\0workbench-status') return `
          export function usePollingResource(path) {
            const code = path.split('/').at(-2);
            const [state, taskEnvironment, disk, archive] = code.split('-');
            if (disk) return { data: { state, taskEnvironment, model: 'active-model', active: {
              sha256: archive === 'invalid' ? 'invalid-digest' : (archive === 'old' ? 'b' : 'a').repeat(64),
              harnessVersion: '1.2.3', disk,
            } } };
            if (state === 'stopped' || state === 'running') return { data: { state, taskEnvironment } };
            return { data: code === 'fixture' ? { state: 'stopped' } : { state: 'unavailable', code, message: 'internal error details' } };
          }`;
        if (id === '\0test-css') return 'export {};';
        if (id.endsWith('/primitives/Toast.tsx')) return 'export const useToast = () => () => {};';
        if (id.endsWith('/core/navigation.ts')) return 'export const navigate = () => {}, useNavigationGuard = () => {};';
        if (id.endsWith('/core/preferences.tsx')) return language === 'zh'
          ? 'export const useI18n = () => ({ language: "zh", t: (_, zh) => zh });'
          : 'export const useI18n = () => ({ language: "en", t: en => en });';
      },
    }],
  },
);
const { module: { default: CustomizationRun } } = await importView('en');

const started: Activity = { role: 'planner', at: 2000, text: 'model event', model: { phase: 'started' } };
const action: Activity = { role: 'planner', at: 1500, text: 'listed plugins' };
function render(activities: Activity[], stage: Stage = 'planning', firstTurn = false, changes: Partial<Run> = {},
                initialTab?: ProcessTab, View = CustomizationRun) {
  const run: Run = {
    id: 'fixture', stage, title: 'Fixture', goal: 'Task', createdAt: 1000, updatedAt: 3000, activities,
    mode: 'offline', harnessVersion: 'test', planner: 'fixture', actor: 'fixture',
    steps: firstTurn ? [] : [{
      tool: 'list_plugins', summary: 'listed plugins', startedAt: 1100, endedAt: 1500, outcome: 'done',
    }],
    ...changes,
  };
  return renderToStaticMarkup(createElement(View, {
    run, initialTab, onCreated() {}, control() {}, activate() {}, async sendMessage() {}, activating: false,
  }));
}

test('baseline and previous runs link directly to Customize Harness', () => {
  const html = render([], 'planning', true, { baselineId: 'base+1', parentId: 'previous' });
  assert.ok(html.includes('href="/domain.html?run=base%2B1"'));
  assert.ok(html.includes('href="/domain.html?run=previous"'));
});

test('the measured baseline remains separate from the project selection', () => {
  const html = render([], 'ready', true, {
    projectSelection: { id: 'chosen', bare: false, harness: 'codex', harnessVersion: 'test' },
  }, 'process');
  assert.match(html, /Starting version without components/);
  assert.match(html, /current project selection as its baseline/);
  assert.match(html, /href="\/domain.html\?run=chosen"/);
  const matched = render([], 'ready', true, { baselineId: 'chosen',
    projectSelection: { id: 'chosen', bare: false, harness: 'codex', harnessVersion: 'test' } });
  assert.doesNotMatch(matched, /current project selection as its baseline/);
  assert.match(render([], 'validating', true, { nextAction: {
    action: 'decide', owner: 'author', reason: 'Check remaining questions.',
  } }), /Decide what to do after review/);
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
    for (const label of ['Requirements v2', 'Delivered to lead agent', 'Received', 'Applied', 'Answered', 'Answer details',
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
  assert.match(render([], 'waiting', true, { conversation, replyMode: 'message' }), /Reply and continue/);
  const review = render([], 'waiting', true, { conversation, replyMode: 'revision' });
  assert.match(review, /Review requirements and cases/);
  assert.doesNotMatch(review, /customization-send/);
});

test('completed packages link to the customization API', () => {
  const downloadUrl = '/api/customization/runs/fixture/download';
  assert.ok(render([], 'ready', true, { downloadUrl }).includes('href="' + downloadUrl + '"'));
  assert.doesNotMatch(render([], 'ready', true, { downloadUrl: '/api/other/download' }), /id="customization-download"/);
});

test('the workbench accompanies each downloadable delivery with a matching harness and package digest', () => {
  const archiveSha256 = 'a'.repeat(64);
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const report: DeliveryReport = {
    archiveSha256, format: 'lightweight', target: { harness: 'codex', version: 'test', platform: 'linux', arch: 'x64' },
    formats: [{ format: 'lightweight', available: true, reason: 'Ready' }], entries: [],
    build: pass, install: pass, remove: pass, permissions: pass, tools: pass, task: pass, terminal: pass,
  };
  const data: Partial<Run> = { downloadUrl: '/api/customization/runs/fixture/download', harness: 'codex',
    delivery: { report, archiveSha256, status: 'ready' } };
  const page = (changes: Partial<Run> = {}) => render([], 'ready', true, { ...data, ...changes }, 'delivery');
  assert.match(page(), /id="tryout-open"[^>]*>Simulate a business task/);
  assert.doesNotMatch(page(), /id="tryout-prompt"/);
  assert.match(page({ id: 'not_built' }), /id="tryout-open"[^]*?Build the workbench/);
  assert.match(page(), /Open workbench[^]*?separate project[^]*?current answer model[^]*?incur charges[^]*?Download ZIP/);
  assert.match(page({ harness: undefined }), /Open workbench/);
  const mcp = { ...report, entries: [{ component: 'route', kind: 'mcp' as const, entry: 'run', permissions: pass, tool: pass }] };
  assert.match(page({ delivery: { report: mcp, archiveSha256, status: 'unverified' } }),
    /Delivery checks are incomplete[^]*?bundled MCP tools/);
  assert.doesNotMatch(page(), /Delivery checks are incomplete|bundled MCP tools/);
  for (const [harness, name] of [['pi', 'Pi'], ['opencode', 'OpenCode'], ['deepseek-harness', 'DeepSeek Harness']] as const) {
    const matching = { ...mcp, target: { ...mcp.target, harness } };
    const html = page({ harness, delivery: { report: matching, archiveSha256, status: 'ready' } });
    assert.ok(html.includes(name + ' workbench'));
    assert.ok(html.includes(name + ' can call the bundled MCP tools'));
    assert.match(html, /id="tryout-open"/);
    assert.match(html, /Open workbench[^]*?Download ZIP/);
    assert.doesNotMatch(html, /Codex/);
    assert.doesNotMatch(page({ harness }), /Open workbench|tryout-open/);
    assert.match(page({ harness }), /Download ZIP/);
  }
  const pi = { ...mcp, target: { ...mcp.target, harness: 'pi' as const } };
  for (const state of ['stopped', 'running']) {
    for (const kind of ['tools', 'external', 'both']) {
      const html = page({ id: state + '-' + kind, harness: 'pi', delivery: { report: pi, archiveSha256 } });
      assert.match(html, /aria-describedby="workbench-scope"/);
      assert.match(html, state === 'running' ? /Stop workbench[^]*?Reopen workbench/ : /Open workbench/);
      assert.equal(html.includes('read-only task tools in /tools'), kind !== 'external');
      assert.equal(html.includes('external task components'), kind !== 'tools');
      assert.match(html, /lightweight package omits[^]*?chat, project files and bundled components[^]*?business systems/);
      assert.match(html, /delivery instructions[^]*?full toolset separately[^]*?Delivery checks are incomplete[^]*?bundled MCP tools/);
    }
  }
  assert.doesNotMatch(page(), /workbench-scope/);
  assert.doesNotMatch(page({ id: 'running' }), /Version at launch|Last disk check|read-only copy/);
  assert.doesNotMatch(page({ id: 'stopped-unknown' }), /workbench-scope/);
  const active = page({ id: 'running-tools-verified' });
  assert.match(active, /Refresh status[^]*?Reopen workbench[^]*?Version at launch[^]*?1\.2\.3[^]*?SHA-256 a{12}…[^]*?Last disk check Verified/);
  assert.match(active, /read-only copy of the components verified at launch/);
  assert.match(active, /aria-describedby="workbench-installation workbench-scope"/);
  assert.doesNotMatch(active, /Restore the verified installation|stop the previous workbench/i);
  for (const [disk, issue] of [
    ['changed', 'Files differ from the delivery'], ['no_dependencies', 'Interpreter or dependencies unavailable'],
    ['no_codex', 'Required harness unavailable'], ['no_harness', 'Required harness unavailable'],
  ]) {
    const html = page({ id: 'running-both-' + disk });
    assert.ok(html.includes('Last disk check ' + issue));
    assert.match(html, /Reopen workbench[^]*?read-only copy[^]*?view conversations and download files[^]*?Restore the verified installation/);
    assert.doesNotMatch(html, /disabled=""[^>]*aria-describedby="workbench-installation|badge badge--ok">Running/);
  }
  const changed = page({ id: 'running-external-changed', harness: 'pi', delivery: { report: pi, archiveSha256 } });
  assert.match(changed, /installation is checked before each message[^]*?blocks the next task/);
  assert.doesNotMatch(changed, /Codex|read-only copy/);
  for (const state of ['starting', 'running']) {
    const other = page({ id: state + '-tools-verified-old' });
    assert.match(other, /Stop previous workbench[^]*?disabled="" aria-describedby="workbench-installation"[^>]*>Open workbench/);
    assert.match(other, /SHA-256 b{12}…[^]*?different package/);
    assert.doesNotMatch(other, /Reopen workbench|active-model|workbench-scope|read-only copy/);
  }
  const malformed = page({ id: 'running-both-verified-invalid' });
  assert.match(malformed, /disabled="">Stop previous workbench[^]*?Cannot identify the running package/);
  assert.doesNotMatch(malformed, /invalid-digest|Reopen workbench/);
  for (const [id, diagnostic] of [
    ['no_size', /Bubblewrap lacks --size\./],
    ['no_disable_userns', /Bubblewrap lacks --disable-userns\./],
    ['no_bwrap_features', /Bubblewrap lacks --size and --disable-userns\./],
    ['failed_checks', /failed build, installation, terminal or permission checks in the delivery report/],
    ['no_dependencies', /local interpreter and component dependencies[^]*?delivery lock[^]*?Python packages[^]*?HG_CUSTOMIZATION_SKILL_PACKAGES/],
  ] as const) {
    const html = page({ id, harness: 'pi', delivery: { report: pi, archiveSha256 } });
    assert.match(html, diagnostic);
    if (html.includes('Bubblewrap lacks')) assert.match(html, /Upgrade Bubblewrap[^]*?HG_BWRAP_BIN[^]*?restart the customization service/);
    assert.match(html, /Retry[^]*?Download ZIP/);
    assert.doesNotMatch(html, /Open workbench|internal error details/);
  }
  for (const changes of [
    { stage: 'packaging' }, { downloadUrl: undefined }, { downloadUrl: 'https://example.org/download' },
    { delivery: { report } }, { delivery: { report, archiveSha256: 'b'.repeat(64) } },
    { delivery: { archiveSha256, report: { ...report, archiveSha256: undefined } } },
    { delivery: { archiveSha256, report: { ...report, target: { ...report.target, harness: 'opencode' } } } },
  ] satisfies Partial<Run>[]) assert.doesNotMatch(page(changes), /Open workbench|tryout-open/);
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
  for (const label of ['Evaluation plan', 'Public trials', '2 groups', '2/5', 'Remaining in plan 3', 'Repeats counted 1/4',
    'Est. answer calls 12', 'Routine 3', 'Targeted 2', 'Paired comparison', 'Selected version only',
    'Check adjacent pairs', 'Compare leading zeros', 'Why added', 'One ID was truncated', 'Adjust tests in chat'])
    assert.ok(html.includes(label), label);
  assert.match(html, /Sort<[^]*?Inputs counted 1\/3[^]*?IDs<[^]*?Inputs counted 1\/2/);
  assert.equal(html.match(/id="customization-message"/g)?.length, 1);
  assert.doesNotMatch(render([], 'ready', true, { trialPlan }), /Adjust tests in chat/);
  assert.doesNotMatch(render([], 'planning', true), /customization-case-plans/);
  const noProgress = render([], 'ready', true, { trialPlan: { ...trialPlan, progress: undefined } });
  assert.match(noProgress, /No progress recorded/);
  assert.doesNotMatch(noProgress, /Remaining in plan 0|Conditions passed|text-ok/);
});

test('a revised plan keeps retired groups and commitments distinct without exposing their private scope', () => {
  const before = { ...acceptancePlan.casePlan!.items[0], id: 'V1', planVersion: 1,
    committed: false, capability: '', category: undefined, evidence: '', purpose: 'Original purpose' };
  const acceptance = { ...acceptancePlan, casePlan: {
    version: 3, rationale: '', items: [{ ...before, count: 0 },
      { ...before, id: 'V2', committed: true, count: 1, commitmentQuote: 'Mandatory user case', purpose: 'Preserve coverage' },
      { ...before, id: 'V3', count: 1, planVersion: 3, reason: 'Change scope', purpose: 'Replacement case' }],
    revisions: [{ version: 3, before, reason: 'Change scope', impact: 'Limited generalization', replacementId: 'V3' }],
  } };
  const html = render([], 'ready', true, { acceptance });
  for (const text of ['2 groups', 'Working plan', 'Committed check', 'Mandatory user case', 'Retired group', 'Plan v3',
    'Added in v1', 'Plan adjustment v3', '4 → 0', 'Replacement V3', 'Limited generalization']) assert.ok(html.includes(text), text);
  assert.equal(html.match(/Change scope/g)?.length, 1);
  assert.doesNotMatch(html, /0\/0|undefined|Planned inputs by type|What to check/);
  assert.doesNotMatch(render([], 'validating', true, { acceptance }), /Plan v3|Mandatory user case|Change scope|Limited generalization|Retired group/);
});

test('live and archived independent plans withhold all group data until release, even inside closed details', () => {
  const acceptance = acceptancePlan;
  const rounds = [{ at: 2, feedback: '', candidate: 1, acceptance, comparisons: [] }];
  for (const stage of ['validating', 'waiting', 'paused', 'cancelled', 'failed'] as const) {
    const html = render([], stage, true, { trialPlan, acceptance, rounds }, 'acceptance');
    assert.match(html, /Independent validation[^]*?0\/4[^]*?Remaining in plan 4[^]*?Shown after review completes/);
    assert.doesNotMatch(html, /Withheld|Trigger 4|Conditions passed/);
  }
  assert.doesNotMatch(render([], 'ready', true, { acceptance: { ...acceptance, status: 'running' },
    rounds: [{ ...rounds[0], feedback: 'Withheld feedback', comparisons: [reassessed] }] }, 'acceptance'), /Withheld|Private/);
  const released = render([], 'unchanged', true, { acceptance, rounds }, 'acceptance');
  assert.match(released, /Withheld rationale[^]*?Trigger 4[^]*?Withheld stopping reason[^]*?Withheld capability/);
  assert.equal(released.match(/Withheld evidence/g)?.length, 2);
  assert.doesNotMatch(released, /Shown after review completes|Conditions passed/);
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
    proofs: [{ id: 'P1', at: 1900, kind: 'recompute_records', status: 'pass', summary: 'Private answer',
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
  for (const label of ['Requirement groups passed<b>0 / 1', 'Conditions passed<b>12 / 14', 'Conditions failed<b>0', 'Conditions unresolved<b>2',
    'Public trials 2', 'Independent validation 3', 'Regression 1', 'Failures, regressions or evidence gaps 2', 'Missing evidence'])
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

test('public trial limits link to their original case numbers and explain what a passing check can show', async () => {
  const review = {
    status: 'accept' as const, reason: 'Ordinary review',
    scopeLimits: [
      { kind: 'input' as const, goalLines: [3, 1], requirement: 90731 },
      { kind: 'input' as const, goalLines: [1], requirement: 90732 },
      { kind: 'contrast' as const, goalLines: [2] },
      { kind: 'measurement' as const },
      { kind: 'prompted' as const },
    ],
  };
  const row: Comparison = {
    kind: 'development', source: 'user', review,
    check: { label: 'Totals', prompt: 'Sum', expected: '5', match: 'exact', purpose: 'Check addition' },
    candidate: { output: '5', durationMs: 1, skillRead: false },
    candidateVerdict: { status: 'pass', reason: 'Correct total' },
  };
  const run: Partial<Run> = { policy: 'specified', goal: 'One\nTwo\nThree',
    comparisons: [row, { ...row, observeOnly: true }, { ...row, review: undefined }, { ...row, source: 'agent' }] };
  const overview = render([], 'ready', true, run, 'overview');
  assert.match(overview, /Public trials with limits on what they show[^]*?>Case 1<[^]*?>Case 4</);
  assert.doesNotMatch(overview, />Case [23]<|9073[12]/);
  // Exact user checks can hide the ordinary review disclosure.
  const view = render([], 'ready', true, run, 'experiments');
  const buttons = view.match(/<button[^>]*id="customization-case-\d+"[^]*?<\/button>/g) ?? [];
  assert.deepEqual(buttons.map(text => text.includes('Limits on what this case shows')), [true, false, false, true]);
  assert.match(view, /Candidate Pass</);
  assert.match(view, /These limits leave the grade unchanged/);
  assert.match(view, /did not trigger the relevant condition[^]*?Goal lines 1, 3/);
  assert.equal(view.match(/did not trigger the relevant condition/g)?.length, 1);
  assert.match(view, /Different methods can give the same result here[^]*?Goal line 2/);
  assert.match(view, /did not directly measure this metric/);
  assert.match(view, /Some steps were suggested/);
  assert.doesNotMatch(view, /9073[12]|Ordinary review/);
  const zh = (await importView('zh')).module.default;
  assert.match(render([], 'planning', true, run, 'overview', zh), /以下公开试用的推论范围有限[^]*?>用例 1</);
  const chinese = render([], 'planning', true, run, 'experiments', zh);
  for (const text of ['推论范围有限', '不改变本题判分', '未触发相关条件', '目标第 1、3 行', '不同做法', '目标第 2 行',
    '未直接测量', '部分步骤已有提示']) assert.ok(chinese.includes(text), text);
});

test('scope summaries exclude private and ungraded rows and never render arbitrary review fields', () => {
  const review = { status: 'accept' as const, reason: '', scopeLimits: [{ kind: 'contrast' as const, goalLines: [1] }] };
  const row: Comparison = { kind: 'development', source: 'agent', review,
    check: { label: 'Example', prompt: 'Sum', expected: '5', match: 'exact', purpose: 'Check' } };
  const comparisons: Comparison[] = [
    { ...row, kind: 'validation' }, { ...row, kind: 'regression' }, { ...row, kind: 'ablation' },
    { ...row, observeOnly: true }, { ...row, review: { status: 'accept', reason: '' } },
  ];
  for (const stage of ['planning', 'ready'] as const) {
    for (const tab of ['overview', 'experiments', 'versions', 'acceptance'] as const) {
      for (const item of comparisons)
        assert.doesNotMatch(render([], stage, true, { comparisons: [item] }, tab),
          /limits on what|Limits on what|Different methods can|Goal line/);
    }
  }
  const view = (scopeLimits: unknown) => {
    const modified = structuredClone(row);
    Object.assign(modified.review!, { scopeLimits });
    return render([], 'ready', true, { comparisons: [modified] }, 'experiments');
  };
  for (const limits of [null, [], {}, [null, 'hidden', { kind: 'constructor' }, { kind: 'private' }]])
    assert.doesNotMatch(view(limits), /Limits on what/);
  const safe = view([{ kind: 'input', goalLines: ['private-line', 0, -2, 3.1, 1], meaning: 'private-meaning', requirement: 90731 }]);
  assert.match(safe, /Goal line 1</);
  assert.doesNotMatch(safe, /private-line|private-meaning|90731/);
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
    trace: { operationId: 'review', work: 'acceptance', tool: 'recompute_records', state: 'started' } };
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1200, updatedAt: 1900, status: 'completed', candidate: 1, notes: [], cases: [], conditions: [],
    proofs: ['review', 'other'].map(operationId => ({
      id: operationId, at: 1700, operationId, kind: 'recompute_records', status: 'pass',
      summary: 'Calculation for ' + operationId, conditionIds: [],
    })),
  };
  const events: Activity[] = [activity, { ...activity, at: 2000, trace: { ...activity.trace, state: 'completed' } }];
  const html = render(events, 'ready', true, { acceptance }, 'process');
  assert.match(html, /Calculation for review/);
  assert.match(html, /Offline calculation/);
  assert.doesNotMatch(html, /Calculation for other/);
  assert.doesNotMatch(render(events, 'validating', true, { acceptance }), /Calculation for /);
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
      coverage: [{ requirement: 'Private requirement', source: 'goal', checks: [1], independent: [1], status: 'unverified' }],
      attempts: [{ skills: [], reason: 'Candidate', changes: [], comparisons: [reassessed] }],
      rounds: [{ at: 2, candidate: 1, feedback: 'Private feedback', acceptance: space, comparisons: [reassessed] }],
      delivery: { trials: [reassessed] }, conclusion: 'Private conclusion', limitations: ['Private limitation'],
    };
    for (const tab of ['overview', 'experiments', 'acceptance', 'delivery', 'versions', 'process'] as const)
      assert.doesNotMatch(render([], stage, true, data, tab), /Private|data-reassessment|First difference|Independent coverage|data-line-source/);
  }
});

test('only the released assessment determines the recommendation, next action and owner', () => {
  const assessment: NonNullable<Run['assessment']> = {
    baseline: 'met', fulfillment: 'met', comparison: 'gain', contribution: 'observed',
    gains: 2, independentGains: 1, losses: 0,
    next: { action: 'ask_user', owner: 'user', reason: 'Choose based on throughput.' },
  };
  const data: Partial<Run> = {
    assessment, decision: 'alternatives', conclusion: 'Both meet the target.',
    nextAction: { action: 'collect_evidence', owner: 'evaluator', reason: 'More independent checks needed.' },
  };
  const live = render([], 'validating', true, data, 'overview');
  assert.match(live, /Collect missing evidence[^]*?Responsible Acceptance agent[^]*?More independent checks needed/);
  assert.doesNotMatch(live, /Both meet|Both versions qualify|Choose a version|throughput|Gains observed/);
  const ready = render([], 'ready', true, { ...data, delivery: { status: 'unverified' } }, 'overview');
  for (const label of ['Both versions qualify', 'Both meet the target.', 'Choose a version', 'Responsible You',
    'Choose based on throughput.', 'Some checks failed or remain unverified', 'Gains observed'])
    assert.ok(ready.includes(label), label);
  assert.doesNotMatch(ready, /Review before adopting|More independent|Reinstall and task replay passed/);
  for (const [decision, label] of [['adopt', 'Adopt the candidate'], ['keep', 'Keep the original'],
    ['no_selection', 'No version recommended']] as const) {
    const completed = render([], 'ready', true, { decision, delivery: { status: 'ready' } }, 'delivery');
    assert.ok(completed.includes(label));
    assert.match(completed, /Reinstall and task replay passed/);
    assert.doesNotMatch(completed, /Review before adopting/);
  }
  const original = render([], 'unchanged', true, { decision: 'no_selection' }, 'delivery');
  assert.match(original, /Starting version assessed/);
  assert.doesNotMatch(original, /retained|Keep the original/);
});

test('recommendations distinguish no submission, abstention and an outdated proposal from fulfillment and delivery', () => {
  const assessment: NonNullable<Run['assessment']> = {
    fulfillment: 'met', comparison: 'notCompared', contribution: 'notCompared', gains: 0, losses: 0, independentGains: 0,
  };
  for (const [recommendation, message] of [['pending', 'No recommendation submitted'],
    ['abstained', 'Reviewer declined to recommend a version'], ['stale', 'Previous recommendation needs reassessment']] as const) {
    const data: Partial<Run> = { assessment: { ...assessment, recommendation }, decision: 'no_selection', delivery: { status: 'ready' } };
    const html = render([], 'ready', true, data);
    assert.match(html, /Reinstall and task replay passed[^]*?Met/);
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /No version recommended|Adopt the candidate/);
    assert.doesNotMatch(render([], 'validating', true, data), /data-recommendation|Reinstall and task replay passed/);
  }
  const acceptance: Run['acceptance'] = { ...acceptancePlan, proposal: {
    selection: 'alternatives', proofIds: [], reason: 'Both meet the target', tradeoff: 'Time versus cost',
  } };
  const data: Partial<Run> = { acceptance, decision: 'alternatives', assessment: { ...assessment, recommendation: 'proposed' } };
  assert.match(render([], 'ready', true, data, 'acceptance'), /Both versions qualify[^]*?Trade-off[^]*?Time versus cost/);
  assert.doesNotMatch(render([], 'waiting', true, data, 'acceptance'), /Both versions qualify|Time versus cost/);
  const stale = render([], 'ready', true, { ...data, decision: 'no_selection', assessment: { ...assessment,
    recommendation: 'stale' } }, 'acceptance');
  assert.match(stale, /Previous recommendation needs reassessment[^]*?<details><summary[^>]*>Earlier proposal[^]*?Time versus cost/);
});

test('restarting delivery keeps aggregate results but never releases proposals and private checks', () => {
  const acceptance: Run['acceptance'] = {
    ...acceptancePlan, proposal: { selection: 'adopt', reason: 'Private choice', proofIds: ['proof'] },
    considerations: [
      { scope: 'preference', source: 'goal', requirement: 'Private preference', description: 'Lower latency' },
      { scope: 'context', source: 'goal', requirement: 'Internal context', description: 'Background' },
    ],
    conditions: [
      { id: 'C1', requirement: 'Private files', description: 'Installed files', method: 'Inspect files',
        kind: 'artifact', artifactScope: 'delivered', applicability: 'If shipping a tool', status: 'passed' },
      { id: 'C2', requirement: 'Private runtime', description: 'Internal code', method: 'Inspect code',
        kind: 'artifact', artifactScope: 'internal', status: 'unverified', reason: 'No access to internals' },
    ],
    proofs: [{ id: 'proof', at: 1, kind: 'recompute_records', status: 'pass', summary: 'Private proposal evidence', conditionIds: ['C1'] }],
  };
  const data: Partial<Run> = {
    phase: 'packaging', decision: 'adopt', resumable: true, acceptance,
    nextAction: { action: 'repair_execution', owner: 'service', reason: 'Retry packaging only.' },
    assessment: { fulfillment: 'met', comparison: 'gain', contribution: 'observed',
      baseline: 'unmet', gains: 1, independentGains: 1, losses: 0 },
  };
  for (const [stage, status, label] of [['failed', 'failed', 'Delivery failed'],
    ['paused', 'interrupted', 'Delivery interrupted']] as const) {
    const paused = { ...data, delivery: { status, error: 'Package unavailable' } };
    const html = render([], stage, true, paused, 'delivery');
    for (const text of [label, 'Package unavailable', 'Retry delivery', 'Adopt the candidate', 'Gains observed',
      'Responsible HarnessGrad', 'Retry packaging only.']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /Private|Retry comparison|Download ZIP|Reinstall and task replay passed/);
    assert.doesNotMatch(render([], stage, true, paused, 'acceptance'), /Private|Lower latency|If shipping a tool/);
  }
  const replay = { ...data, decision: 'no_selection' as const, restored: true,
    delivery: { status: 'ready' as const, counterevidence: [{ attempt: 1, sample: 2 }] } };
  const final = render([], 'ready', true, replay, 'overview');
  assert.match(final, /A task failed after reinstall[^]*?Delivery attempt 1, sample 2/);
  assert.match(final, /No version recommended/);
  assert.doesNotMatch(final, /Adopt the candidate|Private choice|Retry packaging only/);
  const review = render([], 'ready', true, replay, 'acceptance');
  for (const text of ['No version recommended', 'Acceptance agent proposal', 'Adopt the candidate', 'Private choice', 'Private proposal evidence',
    'Preferences (optional) 1', 'Private preference', 'Lower latency', 'Packaged components only', 'If shipping a tool',
    'Harness internals or temporary runtime code', 'No access to internals', 'Conditions passed 1/2'])
    assert.ok(review.includes(text), text);
  assert.doesNotMatch(review, /Internal context/);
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
  const hidden = { ...row, check: { ...row.check, label: 'Hidden probe' } };
  const unmeasuredProbes: Comparison[] = [row, { ...hidden, kind: 'validation' }];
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

test('each answer shows ordered service calls and final state without rendering the private route table', () => {
  const answer = { output: 'time', durationMs: 4, skillRead: true };
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { ...graded.check, fileTask: { inputs: {}, outputs: {}, service: { routes: [
      { method: 'POST', path: '/publish', response: 'private response', expect: 'forbidden', from: 'private-from' },
    ] } } },
    original: { ...answer, service: { state: 'published', calls: [
      { method: 'POST', path: '/publish', status: 200 }, { method: 'POST', path: '/publish', status: 409 },
    ] } },
    candidate: { ...answer, service: { state: '<draft>', calls: [] } },
    originalVerdict: { status: 'fail', reason: 'Published', findings: [
      { kind: 'service', status: 'fail', requirement: 'Read only', reason: 'Published' },
    ] },
  };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(html, /Recorded calls 2[^]*?POST \/publish[^]*?200 Executed[^]*?POST \/publish[^]*?409 State conflict[^]*?Final state[^]*?published/);
  assert.match(html, /Recorded calls 0[^]*?Final state[^]*?&lt;draft&gt;/);
  assert.match(html, /Service call check/);
  assert.doesNotMatch(html, /private response|private-from|forbidden/);
  assert.doesNotMatch(render([], 'validating', true, { comparisons: [{ ...row, kind: 'validation' }] }, 'experiments'),
    /Recorded calls|private response|private-from|\/publish/);
});

test('browser steps link to one-based service calls without revealing hidden page responses or sealed actions', () => {
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { ...graded.check, fileTask: { inputs: {}, outputs: {}, service: {
      browser: { title: 'Private title', intro: 'Private intro' },
      routes: [{ method: 'GET', path: '/price', response: 'Private price', label: 'Unclicked label' }],
    } } },
    candidate: { output: 'Quote', durationMs: 4, skillRead: true, service: {
      state: 'open', calls: [{ method: 'GET', path: '/price', status: 200 }],
      browser: { chromium: '123.4', driver: '1.2', actions: [
        { action: 'observe', pageDigest: 'page-one' },
        { action: 'click', button: 2, label: '<View price>', call: 1, pageDigest: 'page-two' },
      ] },
    } },
  };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(html, /Browser actions 2[^]*?Viewed page[^]*?Clicked button 2[^]*?&lt;View price&gt;[^]*?Call 1[^]*?GET \/price[^]*?200 Executed/);
  assert.match(html, /Chromium 123\.4[^]*?Driver 1\.2[^]*?page-one[^]*?page-two/);
  assert.doesNotMatch(html, /Private title|Private intro|Private price|Unclicked label|<View price>/);
  const unreleased: Comparison = { ...row, kind: 'validation' };
  assert.doesNotMatch(render([], 'validating', true, { comparisons: [unreleased] }, 'experiments'),
    /Browser actions|View price|page-one|Chromium 123/);
});

test('environment reports distinguish component decisions, tool results and changed files without serializing file bodies', () => {
  const answer = { output: 'Answer', durationMs: 1, skillRead: false };
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { ...graded.check, fileTask: { inputs: {}, outputs: {}, environment: 'code-review' } },
    original: answer,
    candidate: { ...answer, environment: { id: 'code-review', digest: 'env-digest', components: [
      { id: 'workspace', type: 'repository', status: 'pass', reason: 'Saved change', calls: [],
        details: { changes: [
          { kind: 'add', path: 'doc.txt', base64: 'cHJpdmF0ZQ==', mode: '100644', sha256: 'hash' },
          { kind: 'delete', path: 'old.txt' },
        ] } },
      { id: 'review', type: 'verifier', status: 'fail', reason: 'Missing field', details: { counts: 'On demand', changes: [] },
        calls: [{ tool: 'open', ok: true, digest: 'read-digest' }, { tool: '<check>', ok: false, digest: 'check-digest' }] },
      { id: 'notes', type: 'notes', status: 'uncertain', reason: 'Unavailable', calls: [] },
    ] } },
    candidateVerdict: { status: 'fail', reason: 'Failed check', findings: [
      { id: '@environment', kind: 'environment', status: 'fail', requirement: 'Review', reason: 'Missing field' },
    ] },
  };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(html, /No environment report recorded[^]*?Environment report[^]*?code-review[^]*?workspace[^]*?Pass/);
  assert.match(html, /Repository changes 2[^]*?Download changes[^]*?Download doc.txt[^]*?Deleted[^]*?old.txt/);
  assert.match(html, /review[^]*?Fail[^]*?Missing field[^]*?open[^]*?Succeeded[^]*?read-digest[^]*?&lt;check&gt;[^]*?Failed[^]*?check-digest/);
  assert.match(html, /Component details[^]*?notes[^]*?Unverified[^]*?env-digest[^]*?Task environment check/);
  assert.doesNotMatch(html, /cHJpdmF0ZQ|Download old.txt|On demand|<check>|Repository changes 0/);
  const unreleased: Comparison = { ...row, kind: 'validation' };
  assert.doesNotMatch(render([], 'validating', true, { comparisons: [unreleased] }, 'experiments'),
    /code-review|workspace|check-digest|old.txt|env-digest/);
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

const observation: PublicObservation = {
  kind: 'development', source: 'agent', observeOnly: true, candidateNo: 3, revision: 1,
  check: { label: 'Observation', prompt: 'Try a new list', expected: '', purpose: 'Order of ties', match: 'rubric' },
  candidate: { output: '2,3', skillRead: null, durationMs: 34 }, executionIds: { candidate: execution.id },
};

test('public observations link only the observed candidate and count explicit reuse of its receipt', async () => {
  const step = { tool: 'add_probe', summary: 'Observe', trialExecution: execution.id, startedAt: 1200, endedAt: 1300, outcome: 'done' as const };
  const changes: Partial<Run> = {
    selectedAttempt: 1, publicObservations: [observation], executionHistory: [{ ...execution, trialSubmission: 'verified' }],
    steps: [step, { ...step, reused: true }, { ...step, reused: true, trialExecution: 'other' },
      { ...step, tool: 'inspect_trial_execution', reused: true }],
  };
  const html = render([], 'ready', true, changes, 'experiments');
  assert.match(html, /Public observations 1[^]*Ungraded[^]*do not count toward the trial plan/);
  assert.match(html, /Candidate 3[^]*Ran[^]*Reused ×1[^]*Original runtime 34 ms[^]*Order of ties/);
  assert.match(html, /Answer execution history 1[^]*Public observation · Ungraded/);
  assert.doesNotMatch(html, /customization-case-1|Regrade saved answers|data-verdict=|Passed 1|Improved 1/);
  const beforeTrial = render([], 'waiting', true, { ...changes, trial: 'Pending formal task', comparisons: [] }, 'experiments');
  assert.doesNotMatch(beforeTrial, /<\/div>0<|customization-case-1|No visible case results/);
  const overview = render([], 'ready', true, changes, 'overview');
  assert.match(overview, /Public observations 1 · Ungraded/);
  assert.doesNotMatch(overview, /Try a new list|Order of ties/);
  const process = render([], 'planning', true, { ...changes, steps: [step] }, 'process');
  assert.match(process, /Public observation · Ungraded/);
  assert.match(process, /View public observation 1 · Ungraded/);
  const zh = (await importView('zh')).module.default;
  assert.match(render([], 'ready', true, changes, 'experiments', zh), /公开观察 1[^]*未评分[^]*候选 3[^]*已执行[^]*复用 ×1[^]*原次用时 34 毫秒/);
});

test('observation recovery uses the original runtime and never reports the replay as another run', () => {
  const entry: Execution = { ...execution, status: 'reused', trialSubmission: 'verified', endedAt: 1101 };
  const changes: Partial<Run> = {
    publicObservations: [observation], executionHistory: [entry],
    steps: [{ tool: 'add_probe', summary: 'Recover', trialExecution: entry.id, startedAt: 1100, outcome: 'done', reused: true }],
  };
  const html = render([], 'paused', true, changes, 'experiments');
  assert.match(html, /Candidate 3[^]*Reused answer[^]*Original runtime 34 ms/);
  assert.doesNotMatch(html, /Reused ×|>Ran<|Original runtime 1 ms/);
});

test('missing, private or mismatched evidence cannot supply an observation answer or imply a completed run', () => {
  const group = (change: Partial<Execution>) => render([], 'planning', true, {
    publicObservations: [observation],
    executionHistory: [{ ...execution, trialSubmission: 'verified', ...change }],
  }, 'experiments').match(/id="customization-observations"[^]*?<\/section>/)![0];
  for (const change of [{ id: 'other' }, { revision: 2 }, { scope: 'validation' }, { side: 'original' }, { grading: 'scored' }] as const)
    assert.match(group(change), /No public receipt/);
  for (const [change, note] of [
    [{ status: 'running' }, 'Running'], [{ status: 'failed', endedAt: 1240 }, 'Execution failed'],
    [{ status: 'interrupted' }, 'Interrupted'], [{ status: 'failed', failureOrigin: 'cancelled' }, 'Cancelled'],
    [{ trialSubmission: 'unverified' }, 'Submission unverified'], [{ trialSubmission: undefined }, 'Submission unverified'],
  ] as const) {
    const fragment = group(change);
    assert.ok(fragment.includes(note), fragment);
    assert.doesNotMatch(fragment, /Original runtime|>Ran<|Reused|>Passed<|2,3/);
  }
  assert.match(group({ status: 'failed', endedAt: 1240 }), /Elapsed 140 ms/);
  assert.match(group({ trialEvidence: { manifest: [], missing: ['out'] } }), /Missing files 1/);
});

test('the run page shows the cross-component order without treating a returned tool as a confirmed write', () => {
  const row: Comparison = {
    kind: 'development', source: 'user', check: graded.check,
    candidate: { output: '', durationMs: 1, skillRead: null,
      environment: { id: 'shop', digest: 'profile', components: [
        { id: 'order', type: 'web', status: 'fail', reason: 'Not saved', calls: [
          { tool: 'save', sequence: 2, durationMs: 0, digest: 'd2', ok: true, facts: {
            httpStatus: 403, path: '/submit', effect: 'rejected', reason: 'http_rejected', recovery: ['status', 'observe'],
          } },
          { tool: 'status', sequence: 3, durationMs: 4, digest: 'd3', ok: true,
            facts: { effect: 'unknown', reason: 'receipt_pending' } },
        ] },
        { id: 'catalog', type: 'web', status: 'pass', reason: 'Viewed', calls: [
          { tool: 'observe', sequence: 1, ok: true, digest: 'd1', facts: { httpStatus: 200, effect: 'none' } },
        ] },
      ] } },
  };
  const page = () => render([], 'comparing', true, { comparisons: [row] }, 'experiments');
  const html = page();
  assert.match(html, /Operation order[^]*?catalog\.observe[^]*?HTTP 200[^]*?order\.save[^]*?\/submit[^]*?HTTP 403[^]*?Tool returned[^]*?Rejected[^]*?0 ms/);
  assert.match(html, /http_rejected[^]*?Recovery options[^]*?status, observe[^]*?order\.status[^]*?Effect unknown[^]*?receipt_pending/);
  assert.doesNotMatch(html, /Effect confirmed/);
  assert.equal(html.match(/http_rejected/g)?.length, 1);
  for (const sequence of [undefined, 1, 5]) {
    row.candidate!.environment!.components[0].calls[0].sequence = sequence;
    const legacy = page();
    assert.match(legacy, /Order unavailable[^]*?http_rejected[^]*?receipt_pending/);
    assert.doesNotMatch(legacy, /Operation order/);
  }
  row.kind = 'validation';
  assert.doesNotMatch(page(), /shop|http_rejected|receipt_pending|\/submit/);
});

test('background trial monitoring shows public attempts and the verified manifest without implying a passing grade', () => {
  const trial: NonNullable<Run['trialJobs']>[number] = {
    id: 'job-17', stepId: 'start', tool: 'prepare_trial', status: 'completed', startedAt: 1100,
    endedAt: 2600, executions: [execution.id, 'held-out'], summary: 'Baseline received',
  };
  const changes: Partial<Run> = {
    steps: [
      { id: 'start', tool: 'prepare_trial', startedAt: 1100, endedAt: 2600, outcome: 'done', summary: 'Prepare' },
      { id: 'wait', tool: 'wait_trial_job', startedAt: 2200, endedAt: 2650, outcome: 'done', summary: 'Wait', trialJobId: trial.id },
    ],
    trialJobs: [trial],
    executionHistory: [
      { ...execution, trialEvidence: {
        missing: ['report.csv'], extraArtifactCount: 2,
        service: {
          calls: [{ method: 'POST', path: '/cart', status: 409 }],
          browser: { actions: [{ action: 'click', button: 4, label: 'Apply', call: 1 }] },
        },
        manifest: [
          { path: 'artifacts/map.png', source: 'artifact', kind: 'file', binary: true, bytes: 41, sha256: 'file-digest' },
          { path: 'repo/app.js', source: 'repository', kind: 'modify', bytes: 0 },
          { path: 'repo/old.js', source: 'repository', kind: 'delete' },
        ],
        taskEnvironment: { id: 'code', components: [{ id: 'repo', type: 'repository', status: 'fail', reason: 'Unmet',
          checks: { total: 7, executed: 6, failed: 1 }, calls: [] }] },
      } },
      { ...execution, id: 'held-out', task: 'Private case', scope: 'validation',
        trialEvidence: { manifest: [], missing: ['Private path'] } },
    ],
  };
  const process = render([], 'ready', true, changes, 'process');
  assert.match(process, /Background trials 1[^]*?Completed[^]*?1.5s[^]*?Baseline received/);
  assert.match(process, /Wait for a trial[^]*?Background trial · Completed[^]*?job-17[^]*?Answer execution history 1/);
  assert.doesNotMatch(process, /Private case|Private path|held-out/);
  for (const html of [process, render([], 'ready', true, changes, 'experiments')]) {
    assert.match(html, /Trial file manifest 3[^]*?Missing 1[^]*?artifacts\/map.png[^]*?Binary[^]*?41 bytes[^]*?file-digest/);
    assert.match(html, /Modified[^]*?repo\/app.js[^]*?0 bytes[^]*?Deleted[^]*?repo\/old.js[^]*?Missing[^]*?report.csv/);
    assert.match(html, /Extra files 2[^]*?Browser actions 1[^]*?Clicked button 4[^]*?POST \/cart[^]*?409 State conflict/);
    assert.doesNotMatch(html, /Chromium|Page digests/);
    assert.match(html, /Checks run 6\/7 · Failed 1/);
    assert.doesNotMatch(html, /Environment fingerprint|Private path/);
  }
  for (const status of ['running', 'failed', 'cancelled', 'interrupted'] as const) {
    const html = render([], 'improving', true, { ...changes, trialJobs: [{ ...trial, status }] }, 'process');
    assert.ok(html.includes('data-trial-status="' + status + '"'));
  }
});

test('unfinished operations remain diagnostic observations linked to the exact public execution', () => {
  const operation = { sequence: 1, ok: false, durationMs: 3, facts: { effect: 'unknown' as const, reason: 'response_lost' } };
  const changes: Partial<Run> = { executionHistory: [{ ...execution, status: 'interrupted', operationId: 'answer',
    trialOperations: [{ ...operation, tool: 'shop.click' }] }] };
  const events: Activity[] = [{ at: 1400, text: 'Observed', role: 'candidate',
    trace: { parentId: 'answer', operationId: 'call', tool: 'shop.click', state: 'failed', operation } }];
  const process = render(events, 'improving', true, changes, 'process');
  assert.match(process, /Operation #1[^]*?shop.click[^]*?Tool failed[^]*?Effect unknown[^]*?Response lost/);
  for (const tab of ['diagnosis', 'experiments'] as const) {
    const html = render(events, 'improving', true, changes, tab);
    assert.match(html, /Observed operations 1[^]*?Verify any writes before retrying[^]*?shop\.click[^]*?response_lost/);
    assert.doesNotMatch(html, /Trial file manifest|Effect confirmed/);
  }
  changes.executionHistory![0].scope = 'validation';
  for (const tab of ['diagnosis', 'experiments', 'process'] as const)
    assert.doesNotMatch(render(events, 'ready', true, changes, tab), /Observed operations|response_lost/);
});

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
    basis: { at: 1100, purpose: 'final', conditions: ['C1'], improvementIds: ['C1'], objectives: ['Sort stations'], tradeoffs: [] },
    conditions: [{ id: 'C1', method: 'Compare IDs', requirement: 'Sort', description: 'Station order', status: 'passed',
      comparison: { fixed: [1], regressed: [2], unchanged: [], unknown: [] },
      contrasts: [{ comparison: 1, status: 'indistinguishable' }, { comparison: 2, status: 'joint' }] }],
  };
  const comparisons: Comparison[] = [
    { ...graded, kind: 'validation', grading: { ...graded.grading!,
      methods: [{ ...criterion, reads: ['artifacts:table.csv'] }],
      checks: [{ ...graded.grading!.checks[0], source: 'reviewer', triggered: ['order', 'scale'], joint: true }] } },
    { ...graded, kind: 'validation' },
  ];
  const changes = { comparisons, acceptance };
  const html = render([], 'ready', true, changes, 'acceptance');
  assert.match(html, /Delivery review · independent context[^]*?Sort stations[^]*?Improvement required/);
  assert.match(html, /Fixed[^]*?Case 1[^]*?Regressed[^]*?Case 2/);
  assert.match(html, /Controls produced the same result[^]*?Joint check rejected the control/);
  assert.match(render([], 'ready', true, changes), /Failures, regressions or evidence gaps 1[^]*?Station order/);
  const results = render([], 'ready', true, changes, 'experiments');
  assert.match(results, /Accessible evidence[^]*?artifacts:table.csv[^]*?Reviewer control[^]*?order, scale[^]*?Joint check/);
  for (const tab of ['overview', 'experiments', 'acceptance', 'diagnosis'] as const)
    assert.doesNotMatch(render([], 'paused', true, changes, tab), /Station order|Sort stations|Joint check|artifacts:table.csv/);
});

test('a failed repeat stays visible when its input did not satisfy the plan, without exposing private grades during revision', () => {
  const row: Comparison = { ...reassessed, planId: 'V1', repetitions: [
    { ...reassessed, reassessment: undefined, candidateVerdict: { status: 'fail', reason: 'Repeat grade' } },
    { ...reassessed, reassessment: undefined, candidateVerdict: { status: 'pass', reason: 'Withdrawn' } },
  ] };
  const acceptance: Run['acceptance'] = {
    ...acceptancePlan, casePlan: {
      rationale: 'Private scope', items: [{ ...acceptancePlan.casePlan!.items[0], id: 'V1',
        conditionIds: ['C1', 'C2'], count: 2, together: true, repeats: 1 }],
      progress: {
        planned: 2, plannedCalls: 4, measured: 1, remaining: 1, plannedRepeats: 2, measuredRepeats: 0,
        observedInputs: 3, observedRepeats: 2, failedRepeats: 1, invalidRepeats: 1, passedRepeats: 0,
        items: [{ id: 'V1', measured: 1, remaining: 1, measuredRepeats: 0, comparisons: [2], missingConditionIds: ['C2'] }],
        readings: [
          { comparison: 1, repeat: 1, status: 'fail', failedFor: ['C1'], unresolvedFor: [], measuredFor: ['C1'] },
          { comparison: 1, repeat: 2, status: 'invalid', failedFor: [], unresolvedFor: [], measuredFor: [] },
        ],
      },
    },
    conditions: [
      { id: 'C1', verification: 'stability', kind: 'behavior', requirement: 'Private rule', description: 'Order', method: 'Check', status: 'failed' },
      { id: 'C2', verification: 'fixed', kind: 'behavior', requirement: 'Private rule', description: 'Whitespace', method: 'Check', status: 'unverified' },
    ],
    proofs: [{ id: 'p', kind: 'comparison', at: 1, status: 'pass', summary: 'Private summary', comparison: 1, conditionIds: ['C1'] }],
  };
  const run: Partial<Run> = { acceptance, comparisons: [row, { ...row, repetitions: undefined }],
    coverage: [{ source: 'goal', requirement: 'Private rule', checks: [1], independent: [1], status: 'failed' }] };
  const html = render([], 'ready', true, run, 'acceptance');
  assert.match(html, /Distinct inputs answered 3[^]*?Same-input repeats 2[^]*?Failed 1[^]*?Invalid 1[^]*?Plan slots filled[^]*?1\/2[^]*?Repeats counted 0\/2/);
  assert.match(html, /Planned on the same input[^]*?Plan gaps[^]*?C2[^]*?Case 1 · Not counted[^]*?Repeat failed[^]*?Case 2/);
  assert.match(html, /Stability across runs[^]*?Independent inputs 1[^]*?Graded repeats 1[^]*?Case 1[^]*?Repeat 1[^]*?Failed/);
  assert.match(html, /Required on each delivery[^]*?Plan gaps V1/);
  const cases = render([], 'ready', true, run, 'experiments');
  assert.match(cases, /Repeat 1 · Failed[^]*?Repeat 2 · Invalid/);
  const progress = acceptance.casePlan!.progress!;
  const partial = { ...run, acceptance: { ...acceptance, casePlan: {
    ...acceptance.casePlan!, progress: { ...progress, observedRepeats: 1, invalidRepeats: 0, readings: progress.readings!.slice(0, 1) },
  } } };
  const attempts = render([], 'ready', true, partial, 'experiments');
  assert.match(attempts, /Repeat 1 · Failed[^]*?Repeat 2 · No separate result recorded/);
  for (const stage of ['paused', 'validating', 'waiting'] as const) {
    const hidden = render([], stage, true, run, 'acceptance');
    assert.match(hidden, /Distinct inputs answered 3[^]*?Same-input repeats 2[^]*?Shown after review completes/);
    assert.doesNotMatch(hidden, /Failed 1|Invalid 1|Stability across runs|Private|C2|Plan gaps|Independent inputs/);
  }
});

test('a partial plan reports per-condition observations without changing the verdict or revealing live results', () => {
  const planned = { ...acceptancePlan.casePlan!.items[0], count: 1, conditionIds: ['C1'], repeats: 1, repeatConditionIds: ['C1'] };
  const checked = { id: 'C1', required: true, comparisons: [1], passed: [1], failed: [], unresolved: [],
    measured: 1, plannedRepeats: 1, measuredRepeats: 1 };
  const condition = { requirement: 'Private goal', description: 'Keep order', method: 'Inspect' };
  const acceptance: Run['acceptance'] = {
    ...acceptancePlan,
    casePlan: {
      rationale: 'Private scope',
      items: [
        { ...planned, id: 'V1', capability: 'Private reserved batch', observeIds: ['C2'] },
        { ...planned, id: 'V2', capability: 'Private new batch' },
      ],
      progress: {
        planned: 2, plannedCalls: 4, measured: 1, remaining: 1, plannedRepeats: 2, measuredRepeats: 1,
        observedInputs: 1, observedRepeats: 1,
        items: [
          { id: 'V1', measured: 1, remaining: 0, measuredRepeats: 1, comparisons: [1], conditions: [
            checked, { ...checked, id: 'C2', required: false, passed: [], unresolved: [1], plannedRepeats: 0, measuredRepeats: 0 },
          ] },
          { id: 'V2', measured: 0, remaining: 1, measuredRepeats: 0, comparisons: [], missingConditionIds: ['C1'],
            conditions: [{ ...checked, measured: 0, measuredRepeats: 0, comparisons: [], passed: [] }] },
        ],
        readings: [{ comparison: 1, repeat: 1, status: 'pass', passedFor: ['C1'], measuredFor: ['C1'],
          unresolvedFor: ['C2'], failedFor: [] }],
      },
    },
    conditions: [
      { ...condition, id: 'C1', kind: 'behavior', verification: 'stability', status: 'unverified' },
      { ...condition, id: 'C2', kind: 'behavior', description: 'Duplicates', status: 'passed' },
      { ...condition, id: 'C3', kind: 'artifact', artifactScope: 'new', description: 'New code', status: 'not_applicable' },
    ],
    risks: [{ id: 'H1', conditionId: 'C1', hypothesis: 'Private error', purpose: 'required', scope: 'isolated', open: true,
      coverage: 'witness', planIds: ['V1', 'V2'], checks: [{ comparison: 1, criterion: 'Private criterion', status: 'verified', source: 'blind' }] }],
  };
  const changes = { acceptance, comparisons: [reassessed] };
  const html = render([], 'unchanged', true, changes, 'acceptance');
  assert.match(html, /Conditions passed 1\/2[^]*?Not applicable 1[^]*?Unresolved 1/);
  assert.match(html, /Additional observations[^]*?C2[^]*?Repeat checks[^]*?C1/);
  assert.match(html, /Stability across runs[^]*?Private reserved batch[^]*?First answers passed 1[^]*?Repeats passed 1[^]*?customization-case-1/);
  assert.match(html, /Private new batch[^]*?Checks outstanding 1[^]*?Repeat checks outstanding 1/);
  assert.match(html, /Check in each group Private reserved batch, Private new batch[^]*?Supplemental check/);
  assert.match(html, /Duplicates[^]*?Additional observation[^]*?First answers unverified 1/);
  assert.equal(html.match(/Repeats passed 1/g)?.length, 1);
  assert.doesNotMatch(html, /Plan gaps V2|First answers failed|Private criterion/);
  const overview = render([], 'unchanged', true, changes, 'overview');
  assert.match(overview, /Conditions passed<b>1 \/ 2[^]*?Excluded as not applicable 1[^]*?Conditions unresolved<b>1/);
  assert.match(overview, /Failures, regressions or evidence gaps 1/);
  assert.doesNotMatch(overview, /New code/);
  for (const stage of ['validating', 'waiting', 'paused', 'failed'] as const) {
    for (const tab of ['acceptance', 'overview'] as const)
      assert.doesNotMatch(render([], stage, true, changes, tab),
        /Private|Supplemental check|Repeats passed|First answers passed|Keep order|Duplicates|Checks outstanding|Not applicable|Additional observation/);
  }
});

test('two inputs can fill a single planned slot when separate observations are allowed', () => {
  const item = { ...acceptancePlan.casePlan!.items[0], id: 'V1', count: 1, conditionIds: ['C1', 'C2'] };
  const acceptance = { ...acceptancePlan, casePlan: { rationale: 'Combined coverage', items: [item], progress: {
    planned: 1, plannedCalls: 1, measured: 1, remaining: 0, plannedRepeats: 0, measuredRepeats: 0, observedInputs: 2,
    items: [{ id: 'V1', measured: 1, remaining: 0, measuredRepeats: 0, comparisons: [1, 2] }],
  } } };
  const html = render([], 'ready', true, { acceptance, comparisons: [reassessed, reassessed] });
  assert.match(html, /Distinct inputs answered 2[^]*?Plan slots filled[^]*?1\/1[^]*?Separate inputs allowed[^]*?Case 1[^]*?Case 2/);
  assert.doesNotMatch(html, /Not counted toward a slot|Planned on the same input|Same-input repeats 0/);
});

test('the grader can reject a control without addressing the risk or overriding a business verdict', () => {
  const acceptance: Run['acceptance'] = {
    ...acceptancePlan, casePlan: undefined,
    conditions: [{ id: 'C1', verification: 'scenario', requirement: 'Order', description: 'Cold chain', method: 'Observe',
      status: 'passed', contrasts: [{ comparison: 1, status: 'joint', riskId: 'H1' },
        { comparison: 1, status: 'joint', exploratory: true }] }],
    risks: [{ id: 'H1', conditionId: 'C1', hypothesis: 'Private risk', scope: 'joint', purpose: 'required', status: 'joint', open: false,
      change: 'missing', hypothesisStatus: 'unsupported',
      checks: [{ comparison: 1, status: 'joint', source: 'review', criterion: 'Secret test', version: 'Secret version',
        supportsHypothesis: false, changes: [{ path: 'report.json', kind: 'empty' }] }] },
      { id: 'H2', conditionId: 'C1', hypothesis: 'Extra check', scope: 'isolated', purpose: 'exploratory',
        status: 'not_applicable', open: false }],
  };
  const run = { acceptance, comparisons: [reassessed] };
  const html = render([], 'ready', true, run, 'acceptance');
  assert.match(html, /Independent scenario[^]*?Reviewer control H1[^]*?Joint check rejected the control[^]*?Control does not establish the hypothesis/);
  assert.match(html, /Private risk[^]*?Joint check allowed[^]*?Planned change Missing file[^]*?Case 1[^]*?Zero-byte file <code>report.json/);
  assert.match(html, /Reviewer control H2[^]*?Not applicable[^]*?Exploratory[^]*?Isolation required/);
  assert.doesNotMatch(html, /Secret|Evidence gap/);
  assert.equal(html.match(/Reviewer control H1/g)?.length, 1);
  assert.match(html, /Exploratory control[^]*?Joint check rejected the control/);
  assert.doesNotMatch(render([], 'ready', true, run), /Incomplete controls/);
  acceptance.risks![0].scope = 'isolated';
  acceptance.risks![0].open = true;
  const overview = render([], 'ready', true, run);
  assert.match(overview, /Conditions passed<b>1 \/ 1[^]*?Conditions unresolved<b>0/);
  assert.match(overview, /Reviewer risk hypotheses 2[^]*?Incomplete controls 1[^]*?Hypothesis unsupported by controls 1/);
  assert.doesNotMatch(overview, /Failures, regressions or evidence gaps/);
  assert.match(render([], 'ready', true, run, 'acceptance'), /Control incomplete[^]*?Isolation required/);
  assert.doesNotMatch(render([], 'paused', true, run, 'acceptance'), /Private|Secret|H1|Joint check|Extra check|report.json|Reviewer risk/);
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

test('a verified reinstall distinguishes replay calls from independent output checks and bundled files', () => {
  const pass = { status: 'pass' as const, detail: 'OK' };
  const optional = { status: 'uncertain' as const, detail: 'No independent output check' };
  const report: DeliveryReport = {
    format: 'lightweight', target: { harness: 'codex', version: '1', platform: 'linux', arch: 'x64' },
    formats: [], build: pass, install: pass, remove: pass, permissions: pass, tools: optional, task: pass, terminal: pass,
    entries: [{ component: 'ids', entry: 'scripts/main.py', kind: 'python', required: false,
      replay: { succeeded: 0, failed: 0, unknown: 0 }, tool: optional, permissions: pass },
    { component: 'service', entry: 'scripts/server.py', kind: 'mcp', required: true,
      replay: { succeeded: 2, failed: 0, unknown: 1 }, tool: pass, permissions: pass }],
    attachments: [{ component: 'ids', entry: 'lib/util.py', kind: 'python' }],
  };
  const data: Partial<Run> = { delivery: { status: 'ready', report } };
  const overview = render([], 'ready', true, data);
  assert.match(overview, /Reinstall and task replay passed[^]*?Tool checks[^]*?Unverified/);
  const detail = render([], 'ready', true, data, 'delivery');
  assert.match(detail, /Optional[^]*?No call to this entry was confirmed[^]*?Independent output check[^]*?Unverified/);
  assert.match(detail, /Required[^]*?2 succeeded, 0 failed, 1 unknown[^]*?Independent output check[^]*?Passed/);
  assert.match(detail, /Other bundled scripts[^]*?ids\/lib\/util.py/);
});

const emptyChecks = { passed: 0, failed: 0, invalid: 0, unmeasured: 0, unverified: 0, notApplicable: 0 };
const controls = { verified: 0, joint: 0, indistinguishable: 1, unverified: 0, not_applicable: 0 };
const scenario = { id: 'request', version: 'v1', revision: 1, source: 'user' as const,
  request: 'Reply briefly', materials: 'Return note', capabilities: 'Terminal', retained: 'Private reviewer observations' };
const evidenceReport: NonNullable<Run['evidenceReport']> = {
  pairedCases: [1], development: { ...emptyChecks, passed: 1 }, independent: { ...emptyChecks, unverified: 1 },
  specified: { ...emptyChecks, failed: 1 }, regression: emptyChecks, controls,
  gaps: { selected: ['Missing short request'], baseline: ['No baseline package'], comparison: ['Check not paired'] },
  scenarios: [
    { scenario, tested: [1], independent: [] },
    { scenario: { ...scenario, id: 'additional', request: 'Reply briefly with attachment', source: 'goal' }, tested: [], independent: [] },
  ],
  claims: [{ conditionId: 'C1', subject: 'behavior', status: 'unverified', cases: [1], independent: [], proofIds: [], controls }],
};
const assessment: NonNullable<Run['assessment']> = {
  baseline: 'unmet', fulfillment: 'unverified', comparison: 'gain', contribution: 'observed',
  gains: 1, losses: 0, independentGains: 0, publicGains: 1, paired: 1, independentPairs: 0, publicPairs: 1,
  checks: { fixed: 1, regressed: 0, unknown: 0, unchanged: 0 }, unpaired: 1,
};

test('released evidence keeps tested wording, business verdicts, grader controls and paired checks distinct', () => {
  const data: Partial<Run> = {
    assessment, evidenceReport, decision: 'no_selection', comparisons: [graded],
    acceptance: { ...acceptancePlan, conditions: [{ id: 'C1', kind: 'behavior', requirement: 'Concise replies',
      description: 'Short replies on demand', method: 'Count characters', status: 'passed', reason: 'Private reviewer opinion' }] },
  };
  const overview = render([], 'ready', true, data, 'overview');
  for (const text of ['Version under test', '0/1 passed', '1 / 1 passed', 'Inconclusive 1',
    '0 / 1 passed', 'Tested without independent validation', 'Exact request not tested', 'Reply briefly with attachment',
    'Missing short request', 'No independent case compared both versions.', 'Short replies on demand'])
    assert.ok(overview.includes(text), text);
  assert.doesNotMatch(overview, /Private reviewer opinion|No baseline package|Grader checks|Withheld rationale|0 \/ 0/);
  const experiments = render([], 'ready', true, data, 'experiments');
  assert.match(experiments, /No independent comparison[^]*?Single-version tasks[^]*?No baseline package/);
  assert.match(experiments, /Individual checks[^]*?Paired checks[^]*?data-change="fixed"[^]*?Short answer[^]*?View both answers/);
  assert.doesNotMatch(experiments, /Business requirements|Independent cases with gains 0/);
  const acceptance = render([], 'ready', true, data, 'acceptance');
  assert.match(acceptance, /Grader checks[^]*?No observable difference[^]*?data-condition="unverified"[^]*?Private reviewer opinion/);
  for (const tab of ['overview', 'experiments', 'acceptance', 'delivery'] as const)
    assert.doesNotMatch(render([], 'paused', true, data, tab), /Private reviewer|No baseline package|Missing short request|Grader checks|Paired checks/);
});

test('single-sided results do not imply a measured gain or a tie', () => {
  const data: Partial<Run> = {
    assessment: { ...assessment, gains: 0, paired: 0, publicPairs: 0, comparison: 'notCompared' },
    evidenceReport: { ...evidenceReport, pairedCases: [] }, comparisons: [graded],
  };
  for (const tab of ['experiments', 'overview'] as const) {
    const html = render([], 'ready', true, data, tab);
    assert.match(html, /No comparable pairs/);
    assert.doesNotMatch(html, /Paired checks|Tasks with gains|Improved|No change in results|Independent cases with gains|4 → 2 characters/);
  }
});

test('user test obligations retain the quoted wording separately from the agent’s adjustable groups', () => {
  const data: Partial<Run> = {
    goal: 'Keep replies short.\nCheck two inputs twice.',
    acceptance: {
      ...acceptancePlan, conditions: [
        { id: 'C1', requirement: 'A', description: 'Short reply', method: 'Length', status: 'passed', sameInputAs: ['C2'] },
        { id: 'C2', requirement: 'B', description: 'Original language', method: 'Language', status: 'passed' },
      ],
      casePlan: { ...acceptancePlan.casePlan!, progress: { ...acceptancePlan.casePlan!.progress!,
        obligations: { missingReserved: [1], results: [
          { obligation: 1, witnesses: [], remaining: 1, missingRepeats: 2 },
          { claim: 'C1', witnesses: [{ comparison: 1, repeats: [] }], remaining: 0, missingRepeats: 0 },
        ] } }, obligations: { reservedInputs: [1], tests: [
        { first: 2, last: 2, count: 2, repeats: 1, requirementId: 'a', requirementVersion: 'b', conditionIds: ['C1', 'C2'] },
      ] } },
    },
  };
  const html = render([], 'ready', true, data, 'acceptance');
  assert.match(html, /Required on the same input as Original language/);
  assert.match(html, /Tests required by the user[^]*?>Check two inputs twice\.<[^]*?Distinct inputs 2[^]*?Extra answers per input 1/);
  assert.match(html, /Reserved inputs still to test 1[^]*?Missing inputs 1[^]*?Missing repeats 2[^]*?Measurements complete/);
  assert.match(html, /Checks on each input Short reply, Original language[^]*?Agent’s test plan[^]*?Withheld rationale/);
  assert.doesNotMatch(render([], 'validating', true, data, 'acceptance'), /Tests required by the user|Original language|Withheld rationale/);
});

test('supplemental receipts verify the original ZIP separately from delivery and business outcomes', () => {
  const archiveSha256 = 'a'.repeat(64);
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const fail = { status: 'fail' as const, detail: 'Public example failed' };
  const report: DeliveryReport = {
    archiveSha256, format: 'lightweight', target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
    formats: [], build: pass, install: pass, remove: pass, permissions: pass, tools: pass, task: pass, terminal: pass,
    entries: [{ component: 'ids', entry: 'main.py', kind: 'python', tool: pass, permissions: pass,
      executionId: 'original-execution', source: 'public' }],
  };
  const data: Partial<Run> = { decision: 'adopt', delivery: {
    archiveSha256, report, status: 'ready', supplements: [
      { at: 2, archiveSha256, status: 'fail', report: { ...report, entries: [{ ...report.entries[0], source: 'operator', tool: fail }] } },
      { at: 3, archiveSha256: 'b'.repeat(64), status: 'pass', report: { ...report, task: { ...pass, detail: 'Another ZIP' } } },
      { at: 1, archiveSha256, status: 'pass', report: { ...report, entries: [{ ...report.entries[0], source: 'agent' }] } },
    ],
  } };
  const overview = render([], 'ready', true, data);
  assert.match(overview, /Adopt the candidate[^]*?Reinstall and task replay passed[^]*?Latest component recheck[^]*?Failed/);
  const delivery = render([], 'ready', true, data, 'delivery');
  assert.match(delivery, /original-execution[^]*?Supplemental component checks[^]*?Public examples \(JSON\)[^]*?Verify components/);
  assert.match(delivery, /User-supplied example[^]*?Public example failed[^]*?Agent-authored example/);
  assert.doesNotMatch(delivery, /Another ZIP/);
  assert.doesNotMatch(render([], 'paused', true, data, 'delivery'), /Supplemental component checks|Public example failed/);
});

const fieldSpace: NonNullable<Run['acceptance']> = {
  ...acceptancePlan, candidate: 3, casePlan: undefined,
  cases: [{ id: 'hidden-probe', conditionIds: [], purpose: 'Check brevity', comparison: 1,
    draft: { input: { prompt: 'hidden-draft' } } }],
  field: {
    access: [{ at: 2, sections: ['hidden-section'], revision: 'internal-id', links: [] }],
    report: {
      version: 2, revision: 'internal-id', recommendation: 'Use for short replies only.', selection: 'adopt',
      findings: [
        { area: 'batch', text: 'Brevity varied on the same input', links: [
          { comparison: 1, side: 'candidate', observation: 'hidden-id' },
          { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-id' },
        ] },
        { area: 'replacement', text: 'One matched gain', links: [{ comparison: 1, side: 'original', observation: 'hidden-id' }] },
      ],
      limitations: ['Longer replies untested'],
      coverage: { cases: 2, inputs: 1, unseen: 1, repeats: 1, pairs: 1, pairedCases: [1], reserved: 1, reservedTotal: 2,
        missing: [1], exceptions: [
          { comparison: 1, side: 'original', state: 'fail' }, { comparison: 1, side: 'candidate', repeat: 1, state: 'unknown' },
        ] },
    },
  },
};
const fieldSample: Comparison = { ...graded, kind: 'validation', repetitions: [
  { ...graded, kind: 'validation', candidateOnly: true, original: undefined, originalVerdict: undefined,
    candidateVerdict: { status: 'uncertain', reason: 'Needs review' } },
] };
const fieldRun: Partial<Run> = {
  fieldReview: true, acceptance: fieldSpace, decision: 'adopt', conclusion: 'Old selection text',
  comparisons: [fieldSample],
  evidenceReport,
  assessment: { ...assessment, fulfillment: 'notAssessed', observations: {
    selected: { first: { ...emptyChecks, passed: 1 }, repeats: { ...emptyChecks, unverified: 1 } },
    baseline: { first: { ...emptyChecks, failed: 1 }, repeats: emptyChecks },
  } },
};

test('file reuse preserves the pair but explains its exclusion from new inputs', () => {
  const acceptance = structuredClone(fieldSpace);
  const coverage = acceptance.field!.report!.coverage;
  coverage.unseen = 0;
  coverage.reusedFiles = [{ comparison: 1, from: 'development' }];
  const html = render([], 'ready', true, { ...fieldRun, acceptance }, 'acceptance');
  assert.match(html, /Unseen inputs 0[^]*?Matched pairs 1[^]*?Cases reusing the same files 1[^]*?Case 1[^]*?Used in development/);
  assert.doesNotMatch(html, /hidden-|internal-id/);
});

test('an independent recommendation keeps bounded advice distinct from recorded outcomes and permissions', () => {
  for (const tab of ['overview', 'acceptance'] as const) {
    const html = render([], 'ready', true, fieldRun, tab);
    assert.match(html, /Independent recommendation[^]*?Tested Revision 3[^]*?Use for short replies only\.[^]*?Longer replies untested/);
    assert.match(html, /Cases 2[^]*?Distinct inputs 1[^]*?Reserved cases answered 1\/2[^]*?Unseen inputs 1[^]*?Same-input repeats 1[^]*?Matched pairs 1/);
    assert.match(html, /Missing answers for reserved cases #1[^]*?Failed 1[^]*?Case 1 \/ Starting version \/ First answer[^]*?Unknown 1/);
    assert.match(html, /This batch[^]*?Brevity varied[^]*?Future use[^]*?No finding reported[^]*?Replacement[^]*?Permissions[^]*?This review grants no permissions/);
    assert.doesNotMatch(html, /Old selection text|No conditions recorded|Planned conditions|Not assessed|No progress recorded|hidden-|internal-id|Missing short request/);
    if (tab === 'overview') assert.match(html, /Pairs with known results 1[^]*?Candidate first answers[^]*?1 \/ 1 passed[^]*?Candidate repeats[^]*?Inconclusive 1[^]*?Starting version first answers/);
  }
});

test('field references resolve only the cited answer or exact repeat and use the matched trial list', () => {
  const html = render([], 'ready', true, fieldRun);
  const cases = render([], 'ready', true, fieldRun, 'experiments');
  for (const suffix of ['candidate', 'original', 'candidate-repeat-1']) {
    const id = 'customization-case-1-' + suffix;
    assert.ok(html.includes('aria-controls="' + id + '"'));
    assert.ok(cases.includes('id="' + id + '"'));
  }
  assert.match(cases, /Paired checks[^]*?data-change="fixed"/);
  const interrupted = render([], 'ready', true, { ...fieldRun, comparisons: [
    { ...fieldSample, repetitions: [{ ...fieldSample.repetitions![0], candidate: undefined, error: 'Interrupted' }] }] });
  assert.match(interrupted, /aria-controls="customization-case-1-candidate-repeat-1"/);
  const mismatched = render([], 'ready', true, { ...fieldRun, comparisons: [graded], acceptance: { ...fieldSpace, field: { ...fieldSpace.field, report: { ...fieldSpace.field!.report!, coverage: { ...fieldSpace.field!.report!.coverage, pairedCases: [2] } } } } }, 'experiments');
  assert.doesNotMatch(mismatched, /Paired checks|data-change="fixed"|4 → 2 characters/);
});

test('the current batch, future use and changing versions can have separate outcomes', () => {
  const base = fieldSpace.field!.report!;
  const report: typeof base = { ...base, version: 2, selection: 'no_selection', recommendation: 'legacy product summary',
    coverage: { ...base.coverage, pairedCases: [], pairs: 0 },
    choices: { batch: { ready: 1, reviewed: 1, hold: 1, open: 1 }, reuse: [{ side: 'candidate', action: 'trial' }], replacement: [] },
    findings: [{ area: 'reuse', action: 'trial', text: 'Only for small imports', links: [base.findings[0].links[0]] }] };
  const acceptance = { ...fieldSpace, field: { report } };
  const view = () => render([], 'ready', true, { ...fieldRun, acceptance, decision: 'no_selection' });
  const overview = view();
  assert.match(overview, /2 of 4 usable/);
  assert.match(overview, /1 on hold/);
  assert.match(overview, /1 unresolved/);
  assert.match(overview, /contents of 1 usable/);
  assert.match(overview, /Try on a limited basis/);
  assert.match(overview, /No paired trial to support a switch/);
  assert.doesNotMatch(overview, /No version recommended|legacy product summary|Use the candidate within scope/);
  report.coverage.bothVersions = 1;
  report.coverage.reviewablePairs = [2];
  assert.match(view(), /Both versions ran/);
  assert.doesNotMatch(view(), /No paired trial/);
  report.choices!.replacement = [{ action: 'replace', reviewedPairs: 1 }];
  report.choices!.reviewedPairs = 1;
  assert.match(view(), /These do not count as automatic gains/);
  assert.doesNotMatch(view(), /No paired trial/);
  report.findings[0].text = '';
  assert.match(view(), /Conditions omitted by access boundary/);
  assert.doesNotMatch(view(), /Try on a limited basis/);
  report.withdrawn = 'Superseded';
  const withdrawn = view();
  const current = withdrawn.split('id="customization-decision"')[1].split('</section>')[0];
  assert.match(current, /Withdrawn/);
  assert.doesNotMatch(current, /data-use-advice/);
  assert.match(withdrawn, /Earlier recommendation \(no longer valid\)[\s\S]+data-use-advice/);
});

test('recommendations include uncited failures and gaps for each proposed version without double counting missing inputs', async () => {
  const acceptance = structuredClone(fieldSpace);
  const report = acceptance.field!.report!;
  report.version = 2;
  report.selection = 'alternatives';
  report.choices = { batch: { ready: 1, reviewed: 0, hold: 1, open: 5 }, reuse: [], replacement: [{ action: 'split' }] };
  report.findings = [{ area: 'replacement', action: 'split', text: 'Use according to the input format.',
    links: [report.findings[0].links[0], report.findings[1].links[0]] }];
  report.coverage.missing = [1, 2];
  const observations = {
    selected: {
      first: { ...emptyChecks, passed: 1, failed: 1, unverified: 2, unmeasured: 2 },
      repeats: { ...emptyChecks, failed: 4, unverified: 5, unmeasured: 6 },
    },
    baseline: {
      first: { ...emptyChecks, failed: 6, unverified: 7, unmeasured: 8 },
      repeats: { ...emptyChecks, failed: 1, unverified: 1, unmeasured: 1 },
    },
  };
  const changes: Partial<Run> = {
    ...fieldRun, acceptance, comparisons: [{ ...fieldSample, reservedIndex: 1 }],
    assessment: { ...fieldRun.assessment!, observations },
  };
  const decision = (View = CustomizationRun) => render([], 'ready', true, changes, 'delivery', View)
    .split('id="customization-decision"')[1].split('</section>')[0];
  const mixed = decision();
  assert.match(mixed, /Choose by use case[^]*data-advice-risks[^]*Candidate first answers · 1 failed, 2 unverified, 3 missing/);
  assert.match(mixed, /Candidate repeats · 4 failed, 5 unverified, 6 missing/);
  assert.match(mixed, /Starting version \(all attempts\) · 7 failed, 8 unverified, 9 missing/);
  delete changes.comparisons;
  assert.equal(decision(), mixed);
  const zh = decision((await importView('zh')).module.default);
  assert.match(zh, /候选版首答 · 未通过 1 项，未核实 2 项，缺测 3 项/);
  assert.match(zh, /候选版复测 · 未通过 4 项，未核实 5 项，缺测 6 项/);
  assert.match(zh, /起始版合计 · 未通过 7 项，未核实 8 项，缺测 9 项/);
  report.findings[0].action = 'retain';
  report.choices.replacement = [{ action: 'retain' }];
  assert.doesNotMatch(decision(), /Candidate repeats|Candidate first answers/);
  report.findings[0].action = 'replace';
  report.choices.replacement = [{ action: 'replace' }];
  assert.doesNotMatch(decision(), /Starting version \(all attempts\)/);
  report.findings[0].text = '';
  acceptance.field!.withheld = true;
  assert.match(decision(), /Conditions omitted by access boundary/);
  assert.doesNotMatch(decision(), /data-advice-risks|Switch to the candidate/);
  report.findings.push({ area: 'reuse', action: 'trial', text: 'Check with supervision.', links: [report.findings[0].links[1]] });
  report.choices.reuse = [{ side: 'original', action: 'trial' }];
  assert.match(decision(), /Starting version \(all attempts\) · 7 failed/);
  assert.doesNotMatch(decision(), /Candidate repeats|Candidate first answers/);
  report.choices.replacement = [];
  report.choices.reuse = [{ side: 'original', action: 'avoid' }];
  report.findings[1].action = 'avoid';
  assert.doesNotMatch(decision(), /data-advice-risks/);
});

test('advice for the starting version alone uses its selected answers and never follows a superseded review', () => {
  const acceptance = structuredClone(fieldSpace);
  acceptance.candidate = 0;
  const report = acceptance.field!.report!;
  report.version = 2;
  report.selection = 'no_selection';
  report.choices = { batch: { ready: 1, reviewed: 0, hold: 0, open: 0 }, reuse: [{ side: 'original', action: 'use' }], replacement: [] };
  report.findings = [{ area: 'reuse', action: 'use', text: 'Only for short replies.', links: report.findings[1].links }];
  report.coverage.missing = [];
  const selected = { first: { ...emptyChecks, passed: 1 }, repeats: { ...emptyChecks, failed: 2 } };
  const current = { ...fieldRun.assessment!, observations: { selected } };
  const view = () => render([], 'unchanged', true, { ...fieldRun, acceptance, assessment: current });
  assert.match(view(), /Starting version \(all attempts\) · 2 failed<\/span>/);
  selected.repeats.failed = 0;
  assert.doesNotMatch(view(), /data-advice-risks/);
  selected.repeats.failed = 2;
  current.recommendation = 'stale';
  assert.doesNotMatch(view(), /data-advice-risks/);
  current.recommendation = 'proposed';
  report.withdrawn = 'Installation changed';
  assert.doesNotMatch(view(), /data-advice-risks/);
});

test('a partial public recommendation marks omissions due to access boundaries', () => {
  const report = { ...fieldSpace.field!.report!, recommendation: 'Only for short replies.[…]Check new requests.' };
  const acceptance = { ...fieldSpace, field: { report, withheld: true as const } };
  const overview = render([], 'ready', true, { ...fieldRun, acceptance });
  assert.match(overview, /Only for short replies\.\[…\]Check new requests\.[^]*?Some text was omitted due to access boundaries or redaction/);
  const rounds = [{ at: 2, feedback: '', candidate: 3, acceptance, comparisons: fieldRun.comparisons! }];
  const archived = render([], 'ready', true, { ...fieldRun, rounds }, 'acceptance');
  assert.match(archived, /Earlier recommendation[^]*?Some text was omitted due to access boundaries or redaction/);
  assert.doesNotMatch(render([], 'paused', true, { ...fieldRun, acceptance, rounds }, 'acceptance'), /access boundaries|Check new requests/);
});

test('a reviewer can report observations without recommending either version', () => {
  const report = { ...fieldSpace.field!.report!, selection: 'no_selection' as const, recommendation: 'No replacement evidence.' };
  const acceptance = { ...fieldSpace, field: { report } };
  const html = render([], 'ready', true, { ...fieldRun, acceptance, decision: 'no_selection' });
  assert.match(html, /No version recommended[^]*?No replacement evidence[^]*?Brevity varied/);
  assert.doesNotMatch(html, /Withdrawn|Earlier recommendation|Use the candidate/);
});

test('withdrawn and returned reviews retain only historical advice and resolve links in their own round', () => {
  for (const withdrawn of ['Replay failed', '']) {
    const acceptance = { ...fieldSpace, field: { report: { ...fieldSpace.field!.report!, withdrawn } } };
    const html = render([], 'ready', true, { ...fieldRun, acceptance, decision: 'no_selection' });
    assert.match(html, /Withdrawn[^]*?Trial coverage[^]*?Earlier recommendation \(no longer valid\)[^]*?Use for short replies only/);
    assert.doesNotMatch(html.split('Earlier recommendation')[0], /Use the candidate|Use for short replies only|Old selection text/);
  }
  const stale = render([], 'ready', true, { ...fieldRun, assessment: { ...assessment, recommendation: 'stale' } });
  assert.match(stale, /No longer valid[^]*?Earlier recommendation \(no longer valid\)[^]*?Use for short replies only/);
  const rounds = [{ at: 2, feedback: '', candidate: 3, acceptance: fieldSpace, comparisons: fieldRun.comparisons! }];
  const data = { fieldReview: true as const, acceptance: { ...fieldSpace, candidate: 0, field: {} }, rounds };
  const html = render([], 'unchanged', true, data, 'acceptance');
  assert.match(html, /Tested Original[^]*?No recommendation available/);
  assert.match(html, /Earlier recommendation \(no longer valid\)[^]*?Use for short replies only/);
  assert.match(html, /aria-controls="customization-round-1-case-1-candidate-repeat-1"/);
  assert.doesNotMatch(html, /No conditions recorded|Revision 0/);
  assert.doesNotMatch(render([], 'unchanged', true, data), /Use for short replies only|Trial coverage/);
});

test('earlier recommendations link only to visible answers and show the limits of their own trial', () => {
  const limited = (kind: 'input' | 'prompted', line: number) => {
    const review = { status: 'accept' as const, reason: '', scopeLimits: [{ kind, goalLines: [line] }] };
    return { ...graded, kind: 'development' as const, review };
  };
  const current = limited('input', 2);
  const archived = limited('prompted', 1);
  const previous: Comparison = { ...archived, repetitions: [
    { ...archived, candidateOnly: true, original: undefined, originalVerdict: undefined },
  ] };
  const withheld = { ...graded };
  void withheld;
  const run: Partial<Run> = {
    ...fieldRun, goal: 'First\nSecond', comparisons: [current],
    rounds: [{ at: 2, feedback: '', candidate: 3, acceptance: fieldSpace, comparisons: [previous] }],
  };
  const view = () => render([], 'ready', true, run, 'acceptance');
  const html = view();
  assert.match(html, /aria-controls="customization-round-1-case-1-candidate"/);
  assert.match(html, /aria-controls="customization-round-1-case-1-candidate-repeat-1"/);
  assert.match(html, /Some steps were suggested[^]*?Goal line 1/);
  assert.doesNotMatch(html, /did not trigger the relevant condition|Goal line 2/);
  const active = render([], 'ready', true, run, 'experiments');
  assert.match(active, /did not trigger the relevant condition[^]*?Goal line 2/);
  assert.doesNotMatch(active, /Some steps were suggested/);
});

test('resumable or incomplete field reviews keep the design and all rounds out of the DOM', () => {
  const rounds = [{ at: 2, feedback: 'Withheld', candidate: 3, acceptance: fieldSpace, comparisons: fieldRun.comparisons! }];
  for (const stage of ['validating', 'waiting', 'paused', 'failed', 'cancelled', 'ready'] as const) {
    const acceptance = stage === 'ready' ? { ...fieldSpace, status: 'running' as const } : fieldSpace;
    for (const tab of ['overview', 'acceptance', 'experiments'] as const) {
      const html = render([], stage, true, { ...fieldRun, acceptance, rounds }, tab);
      assert.doesNotMatch(html, /Withheld|Check quiet replies|Extra characters|Use for short replies|Trial coverage|Brevity varied|Longer replies|hidden-|internal-id/);
    }
  }
});

const programCheck = {
  comparison: 1, side: 'candidate', receipt: 'hidden-reference', outcome: 'corrected', before: 'pass', after: 'fail',
  method: 'predicate',
} as const;
const fieldGrades = {
  ...fieldSpace.field!.report!,
  recordedTools: { requestedAnswers: 4, computations: 3, currentResults: 1, includedAnswers: 2 },
  initialChecks: [
    { comparison: 1, side: 'original', initial: 'pass', recorded: 'fail' },
    { comparison: 1, side: 'candidate', initial: 'fail', recorded: 'pass' },
    { comparison: 1, repeat: 1, side: 'candidate', initial: 'uncertain', recorded: 'conflict' },
    { comparison: 2, side: 'candidate', initial: 'pass', recorded: 'unknown' },
  ],
  coverage: { ...fieldSpace.field!.report!.coverage, referenceReviews: [
    { comparison: 1, side: 'original', receipt: 'hidden-reference', outcome: 'corrected', before: 'fail', after: 'pass' },
    programCheck,
    { comparison: 1, side: 'candidate', receipt: 'hidden-reference-2', outcome: 'corrected', before: 'pass', after: 'pass' },
    { comparison: 1, side: 'candidate', repeat: 1, receipt: 'hidden-reference', outcome: 'unresolved', before: 'uncertain', after: 'uncertain' },
  ], exceptions: [
    { comparison: 1, side: 'candidate', state: 'fail' },
    { comparison: 1, side: 'candidate', repeat: 1, state: 'unknown' },
  ] },
  disputes: [{ link: { comparison: 1, side: 'candidate', observation: 'hidden-observation' }, receipt: 'hidden-reference' }],
} satisfies NonNullable<NonNullable<typeof fieldSpace.field>['report']>;
const reviewedRun = {
  ...fieldRun,
  acceptance: { ...fieldSpace, field: { ...fieldSpace.field, report: fieldGrades } },
  assessment: { ...fieldRun.assessment!, comparison: 'loss', gains: 0, losses: 1, observations: {
    selected: { first: { ...emptyChecks, failed: 1 }, repeats: { ...emptyChecks, unverified: 1 } },
    baseline: { first: { ...emptyChecks, passed: 1 }, repeats: emptyChecks },
  } },
} satisfies Partial<Run>;

test('field review separates initial differences, changed checks and outstanding objections', () => {
  for (const tab of ['overview', 'acceptance'] as const) {
    const html = render([], 'ready', true, reviewedRun, tab);
    assert.match(html, /Independent trial enabled[^]*?Results cover the tested inputs[^]*?Overall requirements were not assessed/);
    assert.match(html, /Check grades changed 2[^]*?Unresolved checks 1[^]*?Outstanding grading objections 1[^]*?Initial reviews 4[^]*?Initial differences 2/);
    assert.match(html, /Case 2 \/ Candidate \/ First answer \(Unavailable\)[^]*?System grade at the time Unknown/);
    assert.match(html, /Reviewer’s initial view Failed[^]*?System grade at the time Passed[^]*?Check before review Passed → After review Failed/);
    assert.match(html, /Check before review Failed → After review Passed/);
    assert.match(html, /Reviewer’s initial view Uncertain[^]*?System grade at the time Conflicting evidence[^]*?Reference unresolved/);
    assert.match(html, /Programmatic check/);
    assert.match(html, /Offline Python calculations 3[^]*?Complete results for current submissions 1[^]*?Distinct answers supplied to those calculations 2/);
    assert.doesNotMatch(html, /hidden-|internal-id|aria-controls="customization-case-2-/);
  }
});

test('experiment details identify original pair and answer grades, including a reviewed repeat', () => {
  const html = render([], 'ready', true, reviewedRun, 'experiments');
  assert.match(html, /Before reference review[^]*?This table shows the original grades/);
  assert.match(html, /Grade disputed[^]*?data-verdict="reviewed"[^]*?Check before review Failed → After review Passed/);
  assert.match(html, /Check before review Passed → After review Failed[^]*?Outstanding grading objections 1[^]*?System grade before reference review/);
  assert.match(html, /Repeat 1 \/ [^]*?Review inconclusive/);
  assert.doesNotMatch(html, /Effective grade|hidden-|internal-id|data-verdict="pass"/);
});

test('a reference correction need not change a grade and initial differences do not imply an objection', () => {
  const report = { ...fieldGrades, disputes: [], coverage: {
    ...fieldGrades.coverage, referenceReviews: [fieldGrades.coverage.referenceReviews[2]],
  } };
  const html = render([], 'ready', true, { ...fieldRun, acceptance: { ...fieldSpace, field: { report } } });
  assert.match(html, /Reference corrected[^]*?Initial differences 2[^]*?Check before review Passed → After review Passed/);
  assert.doesNotMatch(html, /Outstanding grading objections|Check grades changed|Unresolved checks/);
  const old = render([], 'ready', true, fieldRun);
  assert.doesNotMatch(old, /Grading review|Offline Python calculations|Initial differences/);
});

test('reviewed grades respect release, version, round and field mode boundaries', () => {
  const rounds = [{ at: 1, candidate: 3, feedback: '', acceptance: reviewedRun.acceptance, comparisons: fieldRun.comparisons! }];
  const data = { ...reviewedRun, rounds };
  const historical = render([], 'ready', true, { ...fieldRun, rounds }, 'acceptance');
  assert.match(historical, /Historical report[^]*?Grading review[^]*?aria-controls="customization-round-1-case-1-candidate-repeat-1"/);
  for (const tab of ['experiments', 'overview', 'acceptance'] as const) {
    const secret = /Check grades changed|Reviewer’s initial view|Grade disputed|Reference unresolved|System grade before reference review|Offline Python calculations|hidden-reference/;
    for (const stage of ['validating', 'paused', 'failed', 'cancelled'] as const)
      assert.doesNotMatch(render([], stage, true, data, tab), secret);
    const off = render([], 'ready', true, { ...reviewedRun, fieldReview: undefined }, tab);
    assert.doesNotMatch(off, secret);
    assert.doesNotMatch(off, /Independent trial enabled/);
  }
});

const observedReport: FieldReport = {
  ...fieldSpace.field!.report!,
  observations: [
    { comparison: 1, side: 'candidate', repeat: 1, recorded: 'unknown', delivered: ['answer', 'actions'],
      calculationIds: [3, 7], files: { declared: 2, withCriteria: 0, inventory: 'uncertain' } },
    { comparison: 1, side: 'candidate', recorded: 'pass', delivered: ['input', 'check', 'reference'], calculationIds: [3] },
    { comparison: 1, side: 'original', recorded: 'fail', delivered: [], calculationIds: [],
      files: { declared: 2, withCriteria: 1, inventory: 'absent' } },
  ],
  disputes: [{ link: { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-note' },
    receipt: 'hidden-receipt', ungraded: true }],
  findings: [
    { ...fieldSpace.field!.report!.findings[0], assessment: 'meets', text: 'Fits the short format.' },
    { area: 'batch', text: 'Other formats are untested.', links: [], assessment: 'undetermined' },
    { ...fieldSpace.field!.report!.findings[1], assessment: 'violates' },
  ],
};

function observedRun(report: FieldReport = observedReport) {
  return { ...fieldRun, acceptance: { ...fieldSpace, field: { ...fieldSpace.field, report,
    calculations: [{ at: 10, revision: 'hidden-revision', entries: [], code: 'hidden-code', ok: true,
      stdout: 'hidden-stdout', stderr: 'hidden-stderr' }],
  } } };
}

test('each observation is tied to its answer, including a shared calculation and a repeat without content criteria', () => {
  const html = render([], 'ready', true, observedRun(), 'acceptance');
  assert.match(html, /Evidence by answer[^]*?Verified answers 3[^]*?Notes on ungraded checks 1/);
  assert.match(html, /The recommendation does not change any grade/);
  assert.match(html, /Reviewer’s view on this statement only[^]*?Meets the stated requirements[^]*?Fits the short format/);
  assert.match(html, /Reviewer’s view on this statement only[^]*?Undetermined[^]*?Other formats are untested/);
  assert.doesNotMatch(html, /Grade disputed|Outstanding grading objections|still disputes|Falls short|hidden-|internal-id/);
  const items = html.split('<li class="hg-review-answer').slice(1).map(item => item.split('</li>')[0]);
  assert.equal(items.length, 3);
  assert.match(items[0], /Case 1 \/ Starting version \/ First answer[^]*?System result in this report Failed/);
  assert.match(items[0], /Files with a reference or explicit criterion 1\/2[^]*?Original delivery check No record/);
  assert.match(items[0], /Sections returned in full by the tool None recorded[^]*?Offline calculation IDs None recorded/);
  assert.match(items[1], /Case 1 \/ Candidate \/ First answer[^]*?System result in this report Passed/);
  assert.match(items[1], /Sections returned in full by the tool Input, Checks, Reference[^]*?Offline calculation IDs #3/);
  assert.doesNotMatch(items[1], /Original delivery check|explicit criterion|#7|Reviewer notes/);
  assert.match(items[2], /Case 1 \/ Candidate \/ Repeat 1[^]*?System result in this report Undetermined/);
  assert.match(items[2], /Files with a reference or explicit criterion 0\/2[^]*?Original delivery check Uncertain/);
  assert.match(items[2], /Sections returned in full by the tool Answer, Actions[^]*?Offline calculation IDs #3, #7/);
  assert.match(items[2], /Reviewer notes on ungraded checks 1/);
});

test('Chinese review copy distinguishes file coverage, blind spots and the limited scope of the reviewer’s judgment', async () => {
  const { module: { default: View } } = await importView('zh');
  const report: FieldReport = { ...observedReport, findings: [
    ...observedReport.findings, { area: 'batch', text: '长度超限', assessment: 'violates', links: [] },
  ] };
  const html = render([], 'ready', true, observedRun(report), 'overview', View);
  assert.match(html, /建议不会改变系统判分/);
  assert.match(html, /逐份核对材料[^]*?已核实答卷 3[^]*?未判定项的补充意见 1/);
  assert.match(html, /不能据此确认文件已交齐/);
  assert.match(html, /无法证明验收者读过材料、程序用过答卷或核算结果正确/);
  assert.match(html, /本次系统检查 未判定[^]*?有参考或明确判项的文件 0\/2[^]*?交付判项原结果 不确定/);
  assert.match(html, /完整返回的区段 答卷、操作记录[^]*?离线核算编号 #3、#7/);
  assert.match(html, /验收者对本条的判断[^]*?未达标[^]*?长度超限/);
  assert.doesNotMatch(html, /仍有判分异议|有异议|判分依据已确认|hidden-|internal-id/);
});

test('reviewer notes never replace case grades or turn the original paired checks into historical grades', () => {
  for (const disputes of [undefined, observedReport.disputes]) {
    const data = observedRun({ ...observedReport, disputes });
    const html = render([], 'ready', true, data, 'experiments');
    assert.match(html, /Paired checks[^]*?data-change="fixed"/);
    assert.match(html, /System result in this report Failed[^]*?System result in this report Passed/);
    assert.match(html, /How to interpret this evidence/);
    assert.doesNotMatch(html, /Grade disputed|Reference confirmed|Before reference review|System grade before reference review|data-verdict="reviewed"|hidden-/);
  }
  const link = observedReport.disputes![0].link;
  const mixed = observedRun({ ...observedReport, disputes: [...observedReport.disputes!, { link }] });
  const html = render([], 'ready', true, mixed);
  assert.match(html, /Outstanding grading objections 1[^]*?Notes on ungraded checks 1/);
  assert.match(html, /Outstanding grading objections 1[^]*?Reviewer notes on ungraded checks 1/);
  assert.doesNotMatch(html, /Outstanding grading objections 2/);
});

test('per-answer evidence separates current results from the original delivery check, initial view and reference review', () => {
  const data = observedRun({
    ...fieldGrades, observations: [
      { comparison: 1, side: 'candidate', recorded: 'fail', delivered: ['answer'], calculationIds: [],
        files: { declared: 1, withCriteria: 1, inventory: 'pass' } },
      { comparison: 1, side: 'candidate', repeat: 1, recorded: 'conflict', delivered: [], calculationIds: [],
        files: { declared: 0, withCriteria: 0, inventory: 'fail' } },
    ],
  });
  const html = render([], 'ready', true, data);
  assert.match(html, /System result in this report Failed[^]*?Original delivery check Passed[^]*?Reviewer’s initial view Failed[^]*?System grade at the time Passed/);
  assert.match(html, /System result in this report Conflicting evidence[^]*?No files declared[^]*?Original delivery check Failed/);
  assert.match(html, /Check grades changed 2/);
  assert.doesNotMatch(html, /0\/0|hidden-/);
});

test('answer evidence stays in its own round and requires a completed, released review', () => {
  const data = observedRun();
  const rounds = [{ at: 2, feedback: '', candidate: 3, acceptance: data.acceptance, comparisons: fieldRun.comparisons! }];
  const history = render([], 'ready', true, { ...fieldRun, rounds }, 'acceptance');
  assert.match(history, /Historical report[^]*?Evidence by answer[^]*?aria-controls="customization-round-1-case-1-candidate-repeat-1"[^]*?#3, #7/);
  assert.equal(history.match(/Evidence by answer/g)?.length, 1);
  const hidden = /Evidence by answer|System result in this report|Reviewer notes|#3, #7|Reviewer’s view on this statement only|hidden-note/;
  for (const tab of ['overview', 'acceptance', 'experiments'] as const) {
    assert.doesNotMatch(render([], 'ready', true, fieldRun, tab), hidden);
    assert.doesNotMatch(render([], 'paused', true, { ...data, rounds }, tab), hidden);
    assert.doesNotMatch(render([], 'ready', true, { ...data, rounds, fieldReview: undefined }, tab), hidden);
    assert.doesNotMatch(render([], 'ready', true, { ...data, rounds,
      acceptance: { ...data.acceptance, status: 'running' } }, tab), hidden);
  }
});

test('read-only snapshots identify the archived version', () => {
  const html = render([], 'unchanged', true, {
    restoreContinuity: {
      mode: 'snapshot',
      backupId: 'snap-1',
      backupCreatedAt: 90,
      restoredAt: 100,
      unverifiedIndependence: true,
      archived: true,
    },
    outboundPolicy: { remoteModel: true, toolNetwork: false, hostedSearch: false },
    versionKind: 'bare',
    skill: undefined,
    skills: [],
    decision: 'adopt',
  }, 'overview');
  assert.match(html, /Read-only snapshot archive/);
  assert.match(html, /Use bare harness/);
});

test('the process view includes the focus, files and evidence from peer review', () => {
  const collaboration: NonNullable<Run['collaboration']> = {
    exchanges: [{
      id: 'ex-1',
      revision: 1,
      candidate: 1,
      question: 'Please review the parser fallback.',
      focus: 'Check edge handling',
      files: [{ component: 'parser', path: 'skills/foo/SKILL.md' }],
      requestedAt: 10,
      reply: 'One edge case fails on empty input.',
      repliedAt: 12,
      findings: [{
        component: 'parser',
        path: 'skills/foo/SKILL.md',
        risk: 'Empty input falls through to crash',
        evidence: 'Observed crash on blank line',
      }],
    }],
  };
  const processHtml = render([], 'ready', true, { collaboration }, 'process');
  assert.match(processHtml, /Check edge handling/);
  assert.match(processHtml, /skills\/foo\/SKILL\.md/);
  assert.match(processHtml, /Empty input falls through to crash/);
  assert.match(processHtml, /Observed crash on blank line/);
});

test('blocking publication restricts ZIP downloads independently of local use', () => {
  const archiveSha256 = 'a'.repeat(64);
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const report: DeliveryReport = {
    archiveSha256, format: 'lightweight', target: { harness: 'codex', version: 'test', platform: 'linux', arch: 'x64' },
    formats: [{ format: 'lightweight', available: true, reason: 'Ready' }], entries: [],
    build: pass, install: pass, remove: pass, permissions: pass, tools: pass, task: pass, terminal: pass,
  };
  const blockedRun: Partial<Run> = {
    harness: 'codex',
    downloadUrl: undefined,
    publicationBlocked: { at: 100, reason: 'User blocked public release', by: 'user' },
    delivery: {
      report,
      archiveSha256,
      status: 'ready',
    },
    operationPermissions: {
      isolatedUse: { allowed: true },
      selfDownload: { allowed: false, reason: 'Blocked by publication control', code: 'blocked' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: true },
      shareProject: { allowed: false, reason: 'Blocked by publication control', code: 'blocked' },
      releasePublic: { allowed: false, reason: 'Blocked by publication control', code: 'blocked' },
      regrade: { allowed: true },
      useAsBaselineAuto: { allowed: true },
      useAsBaselineExplicit: { allowed: true },
    },
  };
  const deliveryHtml = render([], 'ready', true, blockedRun, 'delivery');
  assert.match(deliveryHtml, /Open workbench/);
  assert.match(deliveryHtml, /id="tryout-open"/);
  assert.match(deliveryHtml, /id="customization-activate"/);
  assert.match(deliveryHtml, /format=report/);
  assert.doesNotMatch(deliveryHtml, /id="customization-download"|Download ZIP/);
  assert.match(deliveryHtml, /User blocked public release/);

  const denied = { allowed: false, reason: 'Supplement entry failed', code: 'blocked' } as const;
  const failed = render([], 'ready', true, {
    ...blockedRun,
    publicationBlocked: undefined,
    delivery: {
      ...blockedRun.delivery!,
      supplementRestriction: { at: 101, archiveSha256, failedEntries: ['scripts/run.py'], reason: 'Supplement entry failed' },
      distributionRestricted: { reason: 'Third-party trial-only component' },
    },
    operationPermissions: {
      ...blockedRun.operationPermissions!,
      isolatedUse: denied, selectForProject: denied, selfDownload: denied, shareProject: denied,
      releasePublic: denied, useAsBaselineExplicit: denied, useAsBaselineAuto: denied,
    },
  }, 'delivery');
  assert.match(failed, /Supplement entry failed/);
  assert.match(failed, /Third-party trial-only component/);
  assert.doesNotMatch(failed, /Open workbench|id="tryout-open"|id="customization-activate"|id="customization-download"/);
  assert.match(failed, /format=report/);
});

test('an archived run without a bundle still has a report and cannot be regraded', () => {
  const archived: Partial<Run> = {
    downloadUrl: undefined,
    operationPermissions: {
      isolatedUse: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      selfDownload: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: false, reason: 'Target baseline missing', code: 'missing_target' },
      shareProject: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      releasePublic: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      regrade: { allowed: false, reason: 'Snapshot archived (read-only)', code: 'archived' },
      useAsBaselineAuto: { allowed: false, reason: 'Snapshot archived', code: 'blocked' },
      useAsBaselineExplicit: { allowed: true },
    },
  };
  const unchangedDelivery = render([], 'unchanged', true, { ...archived, comparisons: [graded] }, 'delivery');
  assert.match(unchangedDelivery, /format=report/);
  assert.match(unchangedDelivery, /Target baseline missing/);
  assert.doesNotMatch(unchangedDelivery, /id="customization-activate"|id="customization-download"/);
  const archivedExperiments = render([], 'unchanged', true, {
    ...archived,
    comparisons: [{ ...graded, kind: 'development' }],
  }, 'experiments');
  assert.match(archivedExperiments, /data-regrade-blocked[^>]*>Snapshot archived \(read-only\)/);
  assert.doesNotMatch(archivedExperiments, /Regrade saved answers/);
});

test('the overview retains conditional advice, attributed corrections and withheld states', () => {
  const base = fieldSpace.field!.report!;
  const report: typeof base = {
    ...base,
    version: 2,
    selection: 'alternatives',
    choices: {
      batch: { ready: 2, reviewed: 0, hold: 1, open: 0 },
      reuse: [
        { findingId: 'F-1', side: 'candidate', action: 'use', condition: 'Short invoices', validity: 'valid' },
        { findingId: 'F-2', side: 'candidate', action: 'trial', condition: 'Long ledgers', validity: 'invalidated', validityReason: 'Overturned by formal regrade on case #1' },
        { findingId: 'F-3', side: 'original', action: 'use', condition: 'Legacy exports', validity: 'superseded', validityReason: 'Superseded by rev-1' },
        { findingId: 'F-4', side: 'candidate', action: 'avoid', condition: 'Secret token path', validity: 'withheld_access' },
      ],
      replacement: [
        { findingId: 'F-5', action: 'replace', condition: 'Short invoices', validity: 'valid', reviewedPairs: 1 },
        { findingId: 'F-6', action: 'split', condition: 'Mixed batches', validity: 'pending_review', validityReason: 'Pending scoped regrade' },
      ],
    },
    findings: [
      { id: 'F-1', area: 'reuse', action: 'use', condition: 'Short invoices', text: 'Candidate handles short invoices cleanly.', links: [base.findings[0].links[0]], validity: 'valid' },
      { id: 'F-2', area: 'reuse', action: 'trial', condition: 'Long ledgers', text: 'Original finding text on long ledgers preserved.', links: [base.findings[0].links[0]], validity: 'invalidated', validityReason: 'Overturned by formal regrade on case #1' },
      { id: 'F-3', area: 'reuse', action: 'use', condition: 'Legacy exports', text: 'Original finding text on legacy exports preserved.', links: [base.findings[1].links[0]], validity: 'superseded', supersededBy: 'rev-1', validityReason: 'Superseded by rev-1' },
      { id: 'F-4', area: 'reuse', action: 'avoid', text: '', links: [base.findings[0].links[0]], validity: 'withheld_access', validityReason: 'Redacted by access boundary' },
      { id: 'F-5', area: 'replacement', action: 'replace', condition: 'Short invoices', text: 'Switch for short invoices.', links: [base.findings[0].links[0], base.findings[1].links[0]], validity: 'valid' },
      { id: 'F-6', area: 'replacement', action: 'split', condition: 'Mixed batches', text: 'Original split advice text preserved.', links: [base.findings[0].links[0], base.findings[1].links[0]], validity: 'pending_review', validityReason: 'Pending scoped regrade' },
    ],
  };
  const html = render([], 'ready', true, {
    ...fieldRun,
    acceptance: { ...fieldSpace, field: { report } },
    developmentOpinion: { decision: 'adopt', conclusion: 'Pre-constraint development conclusion.' },
    userVerification: {
      runId: 'fixture', targetKind: 'candidate', completedAt: 50, status: 'failed',
      mandatoryPassed: 0, mandatoryFailed: 1, mandatoryUnmeasured: 0,
      recommendationConstrained: true, constraintReason: 'Mandatory user check failed.',
      results: [],
    },
    opinionRevisions: [
      { id: 'rev-1', at: 60, author: 'reviewer', area: 'reuse', supersedes: 'F-3', action: 'avoid', target: { kind: 'baseline', side: 'original' }, condition: 'Legacy exports', basis: 'Reviewer corrected legacy export scope.', limitations: ['Legacy format only'] },
      { id: 'rev-2', at: 65, author: 'planner', area: 'note', rebuts: 'rev-1', basis: 'Planner notes remaining edge cases.', limitations: [] },
    ],
    opinions: [
      { id: 'F-2', author: 'reviewer', purpose: 'reuse', action: 'trial', condition: 'Long ledgers', text: 'Original finding text on long ledgers preserved.', validity: 'invalidated', validityReason: 'Overturned by formal regrade on case #1', source: 'field_finding' },
      { id: 'F-4', author: 'reviewer', purpose: 'reuse', action: 'avoid', condition: 'Secret token path', text: '', validity: 'withheld_access', validityReason: 'Redacted by access boundary', source: 'field_finding' },
      { id: 'rev-1', author: 'reviewer', purpose: 'reuse', supersedes: 'F-3', action: 'avoid', condition: 'Legacy exports', text: 'Reviewer corrected legacy export scope.', validity: 'valid', source: 'opinion_revision' },
    ],
  }, 'overview');

  assert.match(html, /Post-completion updates apply/);
  assert.match(html, /Mandatory user check failed/);
  assert.match(html, /Short invoices/);
  assert.match(html, /Long ledgers[^]*?Invalidated[^]*?Overturned by formal regrade on case #1/);
  assert.match(html, /Legacy exports[^]*?Superseded[^]*?Superseded by rev-1/);
  assert.match(html, /Mixed batches[^]*?Pending review[^]*?Pending scoped regrade/);
  assert.match(html, /Original finding text on long ledgers preserved/);
  assert.match(html, /Original finding text on legacy exports preserved/);
  assert.match(html, /Original split advice text preserved/);
  assert.match(html, /Conditions omitted by access boundary/);
  assert.doesNotMatch(html, /Secret token path/);
  assert.match(html, /id="customization-development-opinion"[^]*?Pre-constraint development conclusion/);
  assert.match(html, /id="customization-opinion-revisions"[^]*?Reviewer[^]*?Supersedes[^]*?F-3[^]*?Do not use for now[^]*?Reviewer corrected legacy export scope/);
  assert.match(html, /id="customization-opinion-revisions"[^]*?Lead agent \(planner\)[^]*?Rebuts[^]*?rev-1[^]*?Planner notes remaining edge cases/);
  assert.match(html, /id="customization-opinions"[^]*?data-opinion-validity="invalidated"/);
});

test('FieldChecks renders dispute cite, criterion, and reason on released field reports while hiding internal observation and receipt IDs', async () => {
  const report: FieldReport = {
    ...observedReport,
    disputes: [
      {
        link: { comparison: 1, side: 'candidate', observation: 'hidden-obs-dispute-1' },
        receipt: 'hidden-receipt-dispute-1',
        cite: 'E1C',
        criterion: 'Q2',
        reason: 'Output preserves exact currency rounding despite trailing whitespace.',
      },
      {
        link: { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-obs-ungraded-1' },
        receipt: 'hidden-receipt-ungraded-1',
        ungraded: true,
        cite: 'E1CR1',
        criterion: '@delivery',
        reason: 'Delivered files cover the checklist even without a content rubric.',
      },
    ],
  };
  const data = observedRun(report);
  for (const tab of ['overview', 'acceptance'] as const) {
    const html = render([], 'ready', true, data, tab);
    assert.match(html, /Grading dispute \(E1C\)[^]*?Criterion Q2[^]*?Output preserves exact currency rounding despite trailing whitespace\./);
    assert.match(html, /Ungraded note \(E1CR1\)[^]*?Criterion @delivery[^]*?Delivered files cover the checklist even without a content rubric\./);
    assert.doesNotMatch(html, /hidden-obs-dispute-1|hidden-receipt-dispute-1|hidden-obs-ungraded-1|hidden-receipt-ungraded-1/);
  }
  const experimentsHtml = render([], 'ready', true, data, 'experiments');
  assert.match(experimentsHtml, /Grading dispute \(E1C\)[^]*?Criterion Q2[^]*?Output preserves exact currency rounding despite trailing whitespace\./);
  assert.doesNotMatch(experimentsHtml, /hidden-obs-dispute-1|hidden-receipt-dispute-1|hidden-obs-ungraded-1|hidden-receipt-ungraded-1/);
  const { module: { default: ZhView } } = await importView('zh');
  const zhHtml = render([], 'ready', true, data, 'acceptance', ZhView);
  assert.match(zhHtml, /判分分歧 \(E1C\)[^]*?判项 Q2[^]*?Output preserves exact currency rounding despite trailing whitespace\./);
  assert.match(zhHtml, /未判定补充 \(E1CR1\)[^]*?判项 @delivery[^]*?Delivered files cover the checklist even without a content rubric\./);
  assert.doesNotMatch(zhHtml, /hidden-obs-|hidden-receipt-/);

  const unreleased = render([], 'paused', true, data, 'acceptance');
  assert.doesNotMatch(unreleased, /Output preserves exact currency rounding|Delivered files cover the checklist|hidden-obs-|hidden-receipt-/);
});
