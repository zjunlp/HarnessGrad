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
    ...(changes.conversation && { applyDirectControl() {} }),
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

test('unreported grading tokens stay unknown even when request and retry counts are available', () => {
  const usage = { calls: 0, requests: 3, retries: 1, missingUsage: 2 };
  const plannerMetrics = { requests: 3, requestBytes: 120, retries: 1, failures: 1, missingUsage: 2, corrections: 0, compactions: 0, compactionFailures: 0 };
  const html = render([], 'ready', true, { usageByWork: { grading: usage }, usage, plannerMetrics }, 'overview');
  assert.match(html, /Cache read tokens —[^]*?Cache write tokens —/);
  assert.match(html, /Customization total<\/th><td>—<\/td><td>0<\/td><td>—<\/td><td>—<\/td><td>3<\/td><td>1<\/td><td[^>]*>2/);
  assert.match(html, /Requests include retries/);
});

test('answer usage is separate from the customization total and identifies incomplete request coverage', () => {
  const changes: Partial<Run> = { harness: 'opencode', usage: { calls: 1, input: 10, output: 13 } };
  const actorUsage = { input: 117, output: 25, attempts: 3, reportedAttempts: 2, requests: 5, reportedRequests: 4 };
  const html = render([], 'ready', true, { ...changes, actorUsage }, 'overview');
  assert.match(html, /Customization total<\/th><td>—<\/td><td>1<\/td><td>10<\/td><td>13/);
  assert.match(html, /Answer model · OpenCode/);
  for (const value of ['Input tokens 117', 'Output tokens 25', 'Attempts reporting usage 2/3',
    'Requests reporting usage 4/5', 'Partial usage']) {
    assert.ok(html.includes(value), value);
  }
  const full = render([], 'ready', true, { ...changes,
    actorUsage: { ...actorUsage, reportedAttempts: 3, reportedRequests: 5, output: 0 } }, 'overview');
  assert.doesNotMatch(full, /Partial usage/);
  assert.match(full, /Output tokens 0/);
  for (const usage of [undefined, { attempts: 3, requests: 5, reportedAttempts: 0, reportedRequests: 0 }]) {
    const unknown = render([], 'ready', true, { ...changes, actorUsage: usage }, 'overview');
    assert.match(unknown, /Token usage not reported/);
    if (usage) assert.match(unknown, /Requests reporting usage 0\/5/);
    assert.doesNotMatch(unknown, /Input tokens 0|Output tokens 0/);
  }
});

test('messages are available during work and waiting, while prior versions keep the history and continuation link', () => {
  const conversation: NonNullable<Run['conversation']> = {
    revision: 2, previousRunId: 'v1+a', messages: [
      { id: '1', runId: 'v1+a', text: '<em>change</em>', state: 'applied', createdAt: 1, revision: 2 },
      { id: '2', runId: 'fixture', text: 'why?', state: 'answered', createdAt: 2, reply: 'Answer details' },
      { id: '3', runId: 'fixture', text: 'update', state: 'read', delivery: 'delivered', createdAt: 3 },
      { id: '4', runId: 'fixture', text: 'new', state: 'received', createdAt: 4 },
    ],
  };
  for (const stage of ['planning', 'queued', 'paused', 'waiting'] as const) {
    const html = render([], stage, true, { conversation, resumable: stage === 'paused', replyMode: 'message', questionId: 'question-1' });
    for (const label of ['Requirements v2', 'Delivered to lead agent', 'Received', 'Applied', 'Answered', 'Answer details',
      'href="/domain.html?run=v1%2Ba"', '&lt;em&gt;change&lt;/em&gt;', 'id="customization-send"', 'Visible to the lead and review agents', 'Withdraw message'])
      assert.ok(html.includes(label), label);
    if (stage === 'paused') assert.match(html, /Processed after resume/);
    if (stage === 'waiting') assert.match(html, /Reply and continue/);
  }
  const completed = render([], 'ready', true, { conversation });
  assert.match(completed, /Refine requirements/);
  assert.doesNotMatch(completed, /id="customization-send"/);
  const continued = render([], 'waiting', true, {
    question: 'Original question', conversation: { ...conversation, nextRunId: 'v3/b' },
  });
  assert.match(continued, /Continued in a new version/);
  assert.match(continued, /href="\/domain.html\?run=v3%2Fb"/);
  assert.match(continued, /Original question/);
  assert.doesNotMatch(continued, /customization-clarify|customization-send|Clarification needed|Needs your input/);
  assert.match(render([], 'waiting', true, { conversation, replyMode: 'message', questionId: 'question-1' }), /Reply and continue/);
  const review = render([], 'waiting', true, { conversation, replyMode: 'revision' });
  assert.match(review, /Review requirements and cases/);
  assert.match(review, /customization-send/);
  assert.doesNotMatch(review, /Reply and continue/);
  const fixed = render([], 'ready', true, { conversation: { ...conversation, closingCutoffSequence: 2 } });
  assert.match(fixed, /Message cutoff.*#2/);
  assert.match(fixed, /follow-up only/);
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
  assert.match(active, /mounted read-only and checked before every model request/);
  assert.match(active, /aria-describedby="workbench-installation workbench-scope"/);
  assert.doesNotMatch(active, /Restore the verified installation|stop the previous workbench/i);
  for (const [disk, issue] of [
    ['changed', 'Files differ from the delivery'], ['no_dependencies', 'Interpreter or dependencies unavailable'],
    ['no_codex', 'Required harness unavailable'], ['no_harness', 'Required harness unavailable'],
  ]) {
    const html = page({ id: 'running-both-' + disk });
    assert.ok(html.includes('Last disk check ' + issue));
    assert.match(html, /Reopen workbench[^]*?mounted read-only[^]*?view conversations and download files[^]*?Restore the verified installation/);
    assert.doesNotMatch(html, /disabled=""[^>]*aria-describedby="workbench-installation|badge badge--ok">Running/);
  }
  const changed = page({ id: 'running-external-changed', harness: 'pi', delivery: { report: pi, archiveSha256 } });
  assert.match(changed, /checked before every model request[^]*?blocks the next request/);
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
    ['no_dependencies', /Node\.js or Python versions[^]*?delivery lock[^]*?package cache or local wheel directory/],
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

const reviewField: NonNullable<Run['acceptance']>['field'] = { report: {
  version: 2, revision: 'fixture', findings: [], limitations: [],
  coverage: { cases: 0, inputs: 0, repeats: 0, pairs: 0, exceptions: [] },
} };
const reviewWorkspace: NonNullable<Run['acceptance']> = {
  field: reviewField,
  id: 'review', candidate: 1, startedAt: 1, updatedAt: 2, status: 'completed',
  notes: [], cases: [], proofs: [], conditions: [],
};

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
    'Imported components', 'Demo 1.0.0', 'test/demo@1', 'plugins/demo', 'href="https://github.com/team/repo"', 'License and permitted uses']) {
    assert.ok(html.includes(label));
  }
});

test('selected components can be reviewed without a discovery and without mislabeling a local component', () => {
  const editable = { name: 'local', markdown: 'body', summary: 'example' };
  const html = render([], 'ready', true, {
    trialOnly: true,
    skills: [editable, { ...editable, name: 'derived', derivedFrom: { id: 'upstream', version: 'fixed' } }],
  });
  assert.match(html, /Internal trial only. Package download and sharing are disabled/);
  assert.match(html, /Selected component · derived/);
  assert.doesNotMatch(html, /Selected component · local/);
  assert.equal(html.match(/License and permitted uses/g)?.length, 1);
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

test('case labels and citations agree with independent coverage for the current review', () => {
  const comparisons: Run['comparisons'] = [{
    kind: 'validation', source: 'agent',
    check: { label: 'Parcel', prompt: 'Private task', expected: 'B', match: 'exact', purpose: 'Route' },
    review: { status: 'accept', reason: 'Private review', covers: ['Route（Cold）'], novelCoverage: [] },
    originalVerdict: { status: 'pass', reason: 'OK' },
  }];
  const acceptance: Run['acceptance'] = {
    field: reviewField, id: 'review', startedAt: 1200, updatedAt: 2000, status: 'completed', candidate: 1, notes: [], cases: [],
    conditions: [{ id: 'C1', requirement: 'Order', description: 'Keep order', method: 'Compare rows',
      kind: 'behavior', status: 'passed', proofIds: ['P1'] }],
    proofs: [{ id: 'P1', at: 1900, kind: 'recompute_records', status: 'pass', summary: 'Private answer',
      comparison: 1, conditionIds: ['C1'] }],
  };
  const item = { requirement: 'Order', source: 'goal' as const, checks: [1] };
  const run: Partial<Run> = {
    fieldReview: true, comparisons, acceptance,
    coverage: [{ ...item, status: 'passed', independent: [1] }],
  };
  const html = render([], 'ready', true, run, 'acceptance') + render([], 'ready', true, run, 'experiments');
  assert.match(html, /aria-controls="customization-case-1"[^>]*>Independent case 1/);
  assert.match(html, /1\. Independent validation/);
  assert.match(html, /Conditions checked by this task/);
  assert.match(html, /New branches 0/);
  const other: Partial<Run> = { ...run, coverage: [{ ...item, status: 'unverified', independent: [] }] };
  const unverified = render([], 'ready', true, other, 'acceptance') + render([], 'ready', true, other, 'experiments');
  assert.match(unverified, /1\. Validation case/);
  assert.doesNotMatch(unverified, /Independent case 1/);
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
    field: reviewField, id: 'review', startedAt: 1200, updatedAt: 2000, status: 'completed', candidate: 1, notes: [], cases: [],
    conditions: Array.from({ length: 14 }, (_, i) => ({
      id: 'C' + i, requirement: 'Sort', description: 'Rule ' + i, method: 'Review',
      status: i < 12 ? 'passed' : 'unverified', reason: i < 12 ? 'OK' : 'Missing evidence',
    })),
    proofs: [],
  };
  const coverage: Run['coverage'] = [{ requirement: 'Sort', source: 'goal', checks: [3, 4, 5],
    independent: [3, 4, 5], status: 'unverified' }];
  comparisons[5].kind = 'regression';
  const html = render([], 'ready', true, { comparisons, acceptance, coverage, fieldReview: true });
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
    field: reviewField, id: 'review', startedAt: 1200, updatedAt: 1900, status: 'completed', candidate: 1, notes: [], cases: [], conditions: [],
    proofs: ['review', 'other'].map(operationId => ({
      id: operationId, at: 1700, operationId, kind: 'recompute_records', status: 'pass',
      summary: 'Calculation for ' + operationId, conditionIds: [],
    })),
  };
  const events: Activity[] = [activity, { ...activity, at: 2000, trace: { ...activity.trace, state: 'completed' } }];
  const html = render(events, 'ready', true, { acceptance, fieldReview: true }, 'process');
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
const validationCase: Comparison = {
  kind: 'validation', source: 'agent',
  check: { label: 'Private check', purpose: 'Private purpose', prompt: 'Private input', expected: 'AB\n',
    match: 'rubric', protocol, inputSource: 'user', requirements: [rule, format] },
  review: { status: 'accept', reason: 'Private review', covers: [rule, format],
    independentCoverage: [rule], novelCoverage: [format] },
  original: { output: 'BA', durationMs: 10, skillRead: false },
  candidate: { output: 'AB', durationMs: 20, skillRead: true },
  originalVerdict: { status: 'fail', reason: 'Private order error', findings: [
    { requirement: rule, status: 'fail', reason: 'Private order error' },
    { requirement: format, status: 'uncertain', reason: 'Private formatting concern' },
  ] },
  candidateVerdict: { status: 'uncertain', reason: 'Private formatting concern',
    difference: { position: 3, actual: 'EOF', expected: 'LF' }, findings: [
    { requirement: rule, status: 'pass', reason: 'Private order verified', evidence: { source: 'answer', lines: [1] } },
    { requirement: format, status: 'uncertain', reason: 'Private formatting concern', invalidCriterion: 'Private issue' },
  ] },
};

test('the original request and current interpretation remain visible with the earlier reading and correction', () => {
  const html = render([], 'planning', true, {
    goal: 'Group refunds by status.',
    interpretation: {
      version: 2, at: 3000, revision: 1, reason: 'Include combined states.',
      measurements: [{
        quote: 'Repeat each twice.', scope: 'review', unit: 'inputs', count: 5, repeats: 2, side: 'both',
        requirementVersion: 'v', requirementId: 'count',
      }],
      efficiency: [{
        quote: 'The P95 should be below 2s.', scope: 'review', unit: 'inputs', metric: 'durationMs', window: 'answer',
        statistic: 'percentile', percentile: 95, side: 'selected', comparison: 'selected', role: 'objective',
        normalized: { value: '2', unit: 'seconds' }, includeFailures: true, rationale: 'Measure elapsed time.',
        requirementVersion: 'v', requirementId: 'time',
      }],
      requirements: [{ id: 'R1', source: 'goal', messageId: 'm-1', quote: 'Include returns.', comparison: 'Group with returns.' }],
    },
    interpretationHistory: [{
      version: 1, at: 2000, revision: 1,
      requirements: [{ id: 'R1', source: 'goal', quote: 'Group refunds by status.', comparison: 'Only single states.' }],
    }],
  });
  assert.match(html, /Group refunds by status\.[^]*?Lead agent interpretation[^]*?v2[^]*?Include combined states\./);
  assert.match(html, /Repeat each twice\.[^]*?5 distinct inputs[^]*?Both versions[^]*?Extra answers per input 2/);
  assert.match(html, /The P95 should be below 2s\.[^]*?First answers P95[^]*?At most 2 s[^]*?Includes failed answers/);
  assert.match(html, /Message m-1[^]*?Include returns\.[^]*?Group with returns\.[^]*?v1[^]*?Only single states\./);
});

test('the report separates the proposed comparison, grades and disputed criteria', () => {
  const snapshot = { protocol, comparisons: [validationCase] };
  const html = render([], 'ready', true, snapshot, 'experiments');
  for (const label of ['Shared evaluation protocol', 'Rules retained by the component', 'Inferred', 'Private quote',
    'Private comparison', 'Your input', 'Model-generated criteria', 'Evaluation criteria', 'Independent coverage 1',
    'New branches 1', 'First difference at character 3', 'EOF', 'LF', 'Criterion disputed', 'Private issue',
    'Grades by requirement', 'Private order verified', 'Private formatting concern']) assert.ok(html.includes(label), label);
  assert.match(html, /data-verdict="uncertain"/);
  assert.match(html, /Private rule（Order）<span[^>]*>Independent coverage/);
  assert.match(html, /Private rule（Whitespace）<span[^>]*>New branch/);
  assert.match(render([], 'ready', true, snapshot), /Failed 1[^]*?Unverified 1/);
});

test('validation details remain out of all panels until both run and review are released', () => {
  const acceptance: Run['acceptance'] = {
    id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1, notes: [], proofs: [], cases: [],
    conditions: [{ id: 'C1', requirement: 'Private requirement', description: 'Private condition',
      method: 'Private method', status: 'failed', reason: 'Private explanation' }],
  };
  for (const stage of ['validating', 'improving', 'packaging', 'paused', 'cancelled', 'waiting', 'failed', 'ready'] as const) {
    const space = stage === 'ready' ? { ...acceptance, status: 'running' as const } : acceptance;
    const data: Partial<Run> = {
      protocol, acceptance: space, comparisons: [validationCase],
      coverage: [{ requirement: 'Private requirement', source: 'goal', checks: [1], independent: [1], status: 'unverified' }],
      attempts: [{ skills: [], reason: 'Candidate', changes: [], comparisons: [validationCase] }],
      delivery: { trials: [validationCase] }, conclusion: 'Private conclusion', limitations: ['Private limitation'],
    };
    for (const tab of ['overview', 'experiments', 'acceptance', 'delivery', 'versions', 'process'] as const)
      assert.doesNotMatch(render([], stage, true, data, tab), /Private|First difference|Independent coverage|data-line-source/);
  }
});

function advice(decision: 'adopt' | 'keep' | 'alternatives' | 'no_selection'): Run['opinions'] {
  return [{ id: 'planner-1', author: 'planner', purpose: 'selection', decision,
    text: 'Lead agent rationale', source: 'selection_rationale' }];
}

const bareReview: NonNullable<Run['selectionReview']> = {
  previous: null, targetId: 'bare', harness: 'codex', harnessVersion: '1.0.0',
  candidate: 0, bare: true, fingerprint: 'a'.repeat(64), limitations: [], advice: [],
};

test('the released run distinguishes the signed recommendation, next action and owner', () => {
  const assessment: NonNullable<Run['assessment']> = {
    baseline: 'met', fulfillment: 'met', comparison: 'gain', contribution: 'observed',
    gains: 2, losses: 0,
  };
  const data: Partial<Run> = {
    assessment, opinions: advice('alternatives'), conclusion: 'Both meet the target.',
    nextAction: { action: 'collect_evidence', owner: 'evaluator', reason: 'Check the selected version.' },
  };
  const live = render([], 'validating', true, data, 'overview');
  assert.match(live, /Review the delivery independently[^]*?Responsible Acceptance agent[^]*?Check the selected version/);
  assert.doesNotMatch(live, /Both meet|Choose by use case|Choose a version|throughput|Gains observed/);
  const ready = render([], 'ready', true, { ...data,
    nextAction: { action: 'finish', owner: 'service', reason: 'Delivery checks have ended.' },
    delivery: { status: 'unverified' },
  }, 'overview');
  for (const label of ['Choose by use case', 'Both meet the target.', 'Delivery checks have ended.', 'Installation checks incomplete', 'Gains observed'])
    assert.ok(ready.includes(label), label);
  assert.doesNotMatch(ready, /Review before adopting|Check the selected version|Installation checks passed/);
  for (const [decision, label] of [['adopt', 'Adopt the candidate'], ['keep', 'Keep the original'],
    ['no_selection', 'Declines to recommend a version']] as const) {
    const completed = render([], 'ready', true, { opinions: advice(decision), delivery: { status: 'ready' } }, 'delivery');
    assert.ok(completed.includes(label));
    assert.match(completed, /Installation checks passed/);
    assert.doesNotMatch(completed, /Review before adopting/);
  }
  const original = render([], 'unchanged', true, { opinions: advice('no_selection') }, 'delivery');
  assert.match(original, /Starting version retained/);
  assert.doesNotMatch(original, /Keep the original/);
});

test('optional advice may be absent and an unrequested review adds no empty panel', () => {
  const optional = render([], 'ready', true, { recommendationRequest: 'optional', conclusion: 'Summary of actual output' }, 'acceptance');
  assert.match(optional, /Summary of actual output/);
  assert.doesNotMatch(optional, /Adopt the candidate|Keep the original|Declines|recommendation is missing|hg-tab-acceptance|No acceptance evidence/);
  const required = render([], 'ready', true, {
    recommendationRequest: 'required', limitations: ['Lead recommendation was not supplied.'],
  });
  assert.match(required, /Version recommendation requested · lead agent/);
  assert.match(required, /Lead recommendation was not supplied/);
  const review = render([], 'ready', true, {
    reuseSkill: true, deliveryReview: true, recommendationRequest: 'required',
    opinions: [{ id: 'F-1', author: 'reviewer', source: 'field_finding', purpose: 'reuse', action: 'defer',
      text: 'One answer is insufficient to recommend daily reuse.' }],
  });
  assert.match(review, /Version recommendation requested · independent reviewer/);
  assert.match(review, /One answer is insufficient/);
  assert.doesNotMatch(review, /recommendation is missing|Lead agent rationale/);
  const outdated = render([], 'ready', true, { opinions: [{
    ...advice('adopt')![0], notices: ['A cited answer is unavailable'],
  }] });
  assert.match(outdated, /Adopt the candidate[^]*?Lead agent rationale[^]*?A cited answer is unavailable/);
});

test('restarting delivery keeps aggregate results but keeps signed opinions and private checks sealed', () => {
  const acceptance: Run['acceptance'] = {
    ...reviewWorkspace,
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
    phase: 'packaging', opinions: advice('adopt'), resumable: true, acceptance,
    nextAction: { action: 'repair_execution', owner: 'service', reason: 'Retry packaging only.' },
    assessment: { fulfillment: 'met', comparison: 'gain', contribution: 'observed',
      baseline: 'unmet', gains: 1, losses: 0 },
  };
  for (const [stage, status, label] of [['failed', 'failed', 'Delivery failed'],
    ['paused', 'interrupted', 'Delivery interrupted']] as const) {
    const paused = { ...data, delivery: { status, error: 'Package unavailable' } };
    const html = render([], stage, true, paused, 'delivery');
    for (const text of [label, 'Package unavailable', 'Retry delivery', 'Gains observed',
      'Responsible HarnessGrad', 'Retry packaging only.']) assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /Private|Adopt the candidate|Retry comparison|Download ZIP|Installation checks passed/);
    assert.doesNotMatch(render([], stage, true, paused, 'acceptance'), /Private|Lower latency|If shipping a tool/);
  }
  const replay = { ...data, fieldReview: true as const, nextAction: undefined, opinions: advice('no_selection'), restored: true,
    delivery: { status: 'ready' as const, counterevidence: [{ attempt: 1, sample: 2 }] } };
  const final = render([], 'ready', true, replay, 'overview');
  assert.match(final, /A task failed after reinstall[^]*?Delivery attempt 1, sample 2/);
  assert.match(final, /Declines to recommend a version/);
  assert.doesNotMatch(final, /Adopt the candidate|Private choice|Retry packaging only/);
  const review = render([], 'ready', true, replay, 'acceptance');
  for (const text of ['Private proposal evidence',
    'Preferences (optional) 1', 'Private preference', 'Lower latency', 'Packaged components only', 'If shipping a tool',
    'Harness internals or temporary runtime code', 'No access to internals', 'Conditions passed 1/2'])
    assert.ok(review.includes(text), text);
  assert.doesNotMatch(review, /Internal context/);
});

test('failed delivery offers both retrying the same package and continuing with an editable draft', () => {
  const unavailable = { allowed: false, code: 'no_bundle' };
  const failed: Partial<Run> = {
    phase: 'packaging', resumable: true, delivery: { status: 'failed', error: 'Required tool failed' },
    skills: [{ name: 'sort', summary: 'Sort input', markdown: 'Sort.' }],
    operationPermissions: {
      isolatedUse: unavailable, selfDownload: unavailable, reportDownload: unavailable, selectForProject: unavailable,
      shareProject: unavailable, releasePublic: unavailable, useAsBaselineAuto: unavailable, useAsBaselineExplicit: unavailable,
    },
  };
  const html = render([], 'failed', true, failed);
  for (const label of ['Retry delivery', 'Continue from draft', 'Refine requirements']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /Retry comparison|Download ZIP|Continue and reverify/);
  assert.doesNotMatch(render([], 'failed', true, { ...failed, skills: [] }), /Continue from draft/);
  assert.doesNotMatch(render([], 'failed', true, { ...failed, restoreContinuity: {
    mode: 'snapshot', archived: true, backupId: 'snapshot', backupCreatedAt: 1, restoredAt: 2,
  } }), /Continue from draft/);
  assert.doesNotMatch(render([], 'paused', true, { ...failed, delivery: { status: 'interrupted' } }), /Continue from draft/);
});

test('reinstall and trial replays do not generate a recommendation', () => {
  const data: Partial<Run> = { restored: true, downloadUrl: '/api/customization/runs/fixture/download',
    delivery: { install: 'pass', smoke: 'pass', remove: 'pass' } };
  for (const tab of ['overview', 'delivery'] as const) {
    const html = render([], 'ready', true, data, tab);
    assert.match(html, /Reinstall verified/);
    assert.doesNotMatch(html, /Adopt the candidate|Keep the original/);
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
    install: 'pass', smoke: 'pass', remove: 'pass', archiveSha256: 'new-archive', environmentSha256: 'new-environment',
    assessment: { conclusion: 'Before reinstall', checked: 1, passed: 1, limitations: [] },
    history: [
      { install: 'pass', smoke: 'uncertain', archiveSha256: 'old-archive' },
      { install: 'pass', smoke: 'fail', trials: [trial], reused: [{ sample: 1, from: 1 }], startedAt: 3, endedAt: 4 },
    ],
    reused: [{ sample: 1, from: 1 }],
  };
  const html = render([], 'ready', true, { delivery, restored: true }, 'delivery');
  assert.doesNotMatch(html, /Adopt the candidate|Keep the original/);
  assert.match(html, /Latest attempt #3/);
  assert.match(html, /Earlier attempt #2[^]*?Failed[^]*?Replay 2/);
  assert.match(html, /Sample 1 reused the result from attempt 1/);
  assert.match(html, /First install was out of order/);
  assert.match(html, /new-archive[^]*?new-environment[^]*?old-archive/);
  assert.match(html, /Assessment before delivery checks[^]*?Before reinstall/);
  const pending = render([], 'paused', true, { delivery: {
    ...delivery, history: [{ trials: [{ ...trial, kind: 'validation' }] }],
  } }, 'delivery');
  assert.doesNotMatch(pending, /Before reinstall|First install was out of order/);
});

test('a shared requirement links independent evidence only to the condition it actually tested', () => {
  const data: Partial<Run> = {
    fieldReview: true, comparisons: [validationCase], selectedAttempt: 1,
    coverage: [{ source: 'goal', requirement: 'Private rule', checks: [1], independent: [1], status: 'unverified' }],
    acceptance: {
      field: reviewField, id: 'review', startedAt: 1, updatedAt: 2, status: 'completed', candidate: 1, notes: [], cases: [],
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
  assert.equal(html.match(/Linked to this condition/g)?.length, 2);
  assert.doesNotMatch(html, /Cited by reviewer|Inspected by reviewer/);
  assert.match(html, /This condition · Passed<\/strong>Private order verified/);
  assert.match(html, /data-line-source="answer"[^]*?>AB<\/code>/);
  assert.match(html, /This condition · Inconclusive<\/strong>Private formatting concern/);
  assert.match(html, /Initial result/);
});

test('unmeasured diagnostics stay outside the counts and recommendation', () => {
  const row: Comparison = {
    kind: 'development', source: 'agent',
    check: { label: 'Check the edge', prompt: 'Sort an empty list', expected: '[]', purpose: 'Empty input', match: 'exact' },
    original: { output: '[]', skillRead: false, durationMs: 3 }, originalVerdict: { status: 'pass', reason: 'Earlier answer' },
  };
  const hidden = { ...row, check: { ...row.check, label: 'Hidden probe' } };
  const unmeasuredProbes: Comparison[] = [row, { ...hidden, kind: 'validation' }];
  const html = render([], 'ready', true, { unmeasuredProbes }, 'experiments');
  assert.match(html, /Supplementary diagnostics not measured 1[^]*?excluded from totals[^]*?Check the edge[^]*?Sort an empty list/);
  assert.doesNotMatch(html, /Hidden probe|customization-case-1/);
  assert.doesNotMatch(render([], 'ready', true, { unmeasuredProbes }), /Check the edge|Passed 1|Hidden probe/);
});

test('line citations preserve the source, side and original numbering for both answers', () => {
  const row: Comparison = {
    ...validationCase,
    check: { ...validationCase.check, expected: 'not cited\n  <expected>  \n' },
    original: { ...validationCase.original!, output: 'original first\noriginal second\noriginal third' },
    candidate: { ...validationCase.candidate!, output: 'candidate first\n\n  candidate third\n' },
    originalVerdict: { status: 'fail', reason: 'Wrong', evidence: { source: 'answer', lines: [1, 3] }, findings: [
      { requirement: rule, status: 'uncertain', reason: 'Check criterion', evidence: { source: 'expected', lines: [2] } },
      { requirement: format, status: 'fail', reason: 'Wrong format', evidence: { source: 'answer', lines: [2] } },
    ] },
    candidateVerdict: { status: 'pass', reason: 'Verified', findings: [
      { requirement: rule, status: 'pass', reason: 'Ordered', evidence: { source: 'answer', lines: [1, 3] } },
      { requirement: format, status: 'pass', reason: 'Complete', evidence: { source: 'answer', lines: [3, 4] } },
    ] },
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

test('run metadata names the grading source and shows only recorded thinking levels', () => {
  const models = { planner: 'customizer', actor: 'answerer', mode: 'live' as const };
  const html = render([], 'ready', true, { ...models, plannerThinkingLevel: 'max', actorThinkingLevel: 'off' });
  assert.match(html, /Customization customizer \(Thinking Maximum/);
  assert.match(html, /Answers answerer \(Thinking Off/);
  assert.match(html, /Grading uses the customization model/);
  const independent = render([], 'ready', true, { ...models, grader: 'examiner', graderThinkingLevel: 'high' });
  assert.match(independent, /Grading examiner \(Thinking High/);
  assert.doesNotMatch(independent, /Grading uses the customization model/);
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
};

test('the selected public case links validation and observed deltas without historical statistics', () => {
  const contrasts: Run['contrasts'] = [{ candidate: 1, report: { control: 0, changes: [], checks: [{
    example: 1, before: [], after: [], outcome: 'gain',
  }] } }];
  const html = render([], 'ready', true, { comparisons: [graded], contrasts }, 'experiments');
  for (const label of ['Scoring methods 1', 'Validation checks passed 1/1', 'Short sample', 'Initial findings',
    'Recheck limit', '4 → 2 characters', 'Change -2 characters',
    'Lower is better'])
    assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /Sample SD|Valid pairs|Too few pairs/);
  const withheld = { comparisons: [{ ...graded, kind: 'validation' as const }], contrasts };
  for (const stage of ['paused', 'validating', 'cancelled', 'failed'] as const)
    assert.doesNotMatch(render([], stage, true, withheld, 'experiments'),
      /Short sample|Answer length|Short answer|Repeat.*differences/);
});

test('a failed control does not display a measured improvement', () => {
  const row: Comparison = { ...graded, grading: { ...graded.grading!, status: 'invalid', reason: 'Control failed' } };
  const html = render([], 'ready', true, { comparisons: [row] }, 'experiments');
  assert.match(html, /Unverified/);
  assert.doesNotMatch(html, /data-metric=|>Improved</);
  const failed = render([], 'failed', true, { comparisons: [row] }, 'experiments');
  assert.match(failed, /Invalid method[^]*?Control failed/);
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
  assert.doesNotMatch(html, /customization-case-1|data-verdict=|Passed 1|Improved 1/);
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

test('later judgments stay with the observed execution even when a formal answer passes', () => {
  const diagnostic = { executionId: execution.id, candidate: 3, side: execution.side, status: execution.status,
    at: execution.at, firstAttempt: execution.id, firstScored: 'scored', observation: 1,
    postHoc: [{ request: 'later', status: 'fail' as const }] };
  const changes: Partial<Run> = {
    selectedAttempt: 3, publicObservations: [observation], executionHistory: [{ ...execution, trialSubmission: 'verified' }],
    comparisons: [{ ...graded, executionIds: { candidate: 'scored' } }], diagnosticObservations: [diagnostic],
    postHocAssessments: [{ execution: execution.id, candidate: 3, side: 'candidate', sourceRunId: 'run',
      author: 'planner', request: 'later', criteriaVersion: 'v2', at: 2, status: 'fail' }],
  };
  const overview = render([], 'ready', true, changes);
  assert.match(overview, /Later checks, outside formal scores 1[^]*?Candidate 3 · Observation 1[^]*?Post-hoc grade · Fail/);
  const html = render([], 'ready', true, changes, 'experiments');
  assert.match(html, /Public observations 1[^]*?Includes later checks[^]*?Post-hoc grade · Fail/);
  const observed = html.slice(html.indexOf('data-observation="1"')).split('</details>')[0];
  assert.doesNotMatch(observed, /data-verdict=/);
});

test('a later assessment on a public trial links the actual attempt, later score and review history', () => {
  const row: Comparison = { ...graded, grading: undefined, candidateVerdict: undefined,
    executionIds: { candidate: execution.id } };
  const data: Partial<Run> = {
    policy: 'trial', selectedAttempt: 1, executionHistory: [{ ...execution, trialSubmission: 'verified' }],
    comparisons: [row, { ...graded, executionIds: { candidate: 'scored' } }],
    diagnosticObservations: [{ executionId: execution.id, candidate: 1, side: 'candidate', status: 'completed',
      at: 1, firstAttempt: execution.id, firstScored: 'scored', postHoc: [{ request: 'later', status: 'fail' }] }],
    postHocAssessments: [{ execution: execution.id, candidate: 1, side: 'candidate', sourceRunId: 'run',
      author: 'planner', request: 'later', criteriaVersion: 'v2', at: 2, status: 'fail' },
    { execution: 'scored', candidate: 1, side: 'candidate', sourceRunId: 'previous',
      author: 'reviewer', request: 'again', criteriaVersion: 'v3', at: 3, status: 'pass' }],
    observationAssessments: [{ execution: execution.id, request: 'later', criteria: { expected: 'XYZ', match: 'exact' },
      candidate: 1, side: 'candidate', sourceRunId: 'run',
      postHocEvaluation: { attachedAt: 2, reason: 'Afterwards', priorBlind: false },
      grading: graded.grading!, verdict: { status: 'fail', reason: 'Answered differently' } }],
  };
  assert.match(render([], 'ready', true, data), /Candidate 1 · Case 1[^]*?Post-hoc grade · Fail[^]*?Case 2[^]*?Reviewer[^]*?Post-hoc grade · Pass[^]*?previous\/scored/);
  const html = render([], 'ready', true, data, 'experiments');
  assert.match(html, /First attempt on this input and version[^]*?answer-1[^]*?First answer scored against predefined criteria[^]*?scored[^]*?Case 2/);
  assert.match(html, /Post-hoc grade, excluded from formal scores[^]*?Criteria added later · XYZ[^]*?Answered differently/);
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
      { ...execution, trialSubmission: 'verified', trialEvidence: {
        missing: ['report.csv'], extraArtifactCount: 2, artifactOmissions: { type: 1, private: 1 },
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
    assert.match(html, /Items not collected 2 Unsupported file type 1, Protected content 1[^]*?Browser actions 1[^]*?Clicked button 4[^]*?POST \/cart[^]*?409 State conflict/);
    assert.match(html, /\/api\/customization\/runs\/fixture\/executions\/answer-1\/file\?path=artifacts%2Fmap.png/);
    assert.doesNotMatch(html, /file\?path=repo|held-out\/file/);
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
    selectedAttempt: 1, comparisons: [row], executionHistory: [execution,
      { ...execution, side: 'original', id: 'baseline', status: 'running' }],
  };
  for (const tab of ['overview', 'process', 'experiments', 'diagnosis', 'acceptance', 'versions', 'delivery'] as const) {
    const html = render([], 'comparing', true, changes, tab);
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
    ...reviewWorkspace,
    conditions: [{ id: 'C1', method: 'Compare IDs', requirement: 'Sort', description: 'Station order', status: 'passed',
      comparison: { fixed: [1], regressed: [2], unchanged: [], unknown: [] },
      contrasts: [{ comparison: 1, status: 'indistinguishable', criterion: 'C' }, { comparison: 2, status: 'joint', criterion: 'D' }] }],
  };
  const comparisons: Comparison[] = [
    { ...graded, kind: 'validation', grading: { ...graded.grading!,
      methods: [{ ...criterion, reads: ['artifacts:table.csv'] }],
      checks: [{ ...graded.grading!.checks[0], source: 'reviewer', triggered: ['order', 'scale'], joint: true }] } },
    { ...graded, kind: 'validation' },
  ];
  const changes = { comparisons, acceptance, fieldReview: true as const };
  const html = render([], 'ready', true, changes, 'acceptance');
  assert.match(html, /Fixed[^]*?Case 1[^]*?Regressed[^]*?Case 2/);
  assert.match(html, /Controls produced the same result[^]*?Joint check rejected the control/);
  assert.match(render([], 'ready', true, changes), /Failures, regressions or evidence gaps 1[^]*?Station order/);
  const results = render([], 'ready', true, changes, 'experiments');
  assert.match(results, /Planned access[^]*?artifacts:table.csv[^]*?Reviewer control[^]*?order, scale[^]*?Joint check/);
  for (const tab of ['overview', 'experiments', 'acceptance', 'diagnosis'] as const)
    assert.doesNotMatch(render([], 'paused', true, changes, tab), /Station order|Sort stations|Joint check|artifacts:table.csv/);
});

test('a failed repeat stays visible alongside a passing first answer, without exposing private grades during revision', () => {
  const row: Comparison = { ...validationCase, repetitions: [
    { ...validationCase, candidateVerdict: { status: 'fail', reason: 'Repeat grade' } },
    { ...validationCase, candidateVerdict: { status: 'uncertain', reason: 'Missing detail' } },
  ] };
  const acceptance: Run['acceptance'] = {
    ...reviewWorkspace,
    conditions: [
      { id: 'C1', verification: 'stability', kind: 'behavior', requirement: 'Private rule', description: 'Order', method: 'Check', status: 'failed' },
      { id: 'C2', verification: 'fixed', kind: 'behavior', requirement: 'Private rule', description: 'Whitespace', method: 'Check', status: 'unverified' },
    ],
    proofs: [{ id: 'p', kind: 'comparison', at: 1, status: 'pass', summary: 'Private summary', comparison: 1, conditionIds: ['C1'] }],
  };
  const run: Partial<Run> = { fieldReview: true, acceptance, comparisons: [row, { ...row, repetitions: undefined }],
    repeatReadings: [
      { comparison: 1, repeat: 1, status: 'fail', failedFor: ['C1'], unresolvedFor: [], measuredFor: ['C1'] },
      { comparison: 1, repeat: 2, status: 'uncertain', failedFor: [], unresolvedFor: ['C2'], measuredFor: [] },
    ],
    coverage: [{ source: 'goal', requirement: 'Private rule', checks: [1], independent: [1], status: 'failed' }] };
  const html = render([], 'ready', true, run, 'acceptance');
  assert.match(html, /Stability across runs[^]*?Independent inputs 1[^]*?Graded repeats 1[^]*?Case 1[^]*?Repeat 1[^]*?Failed/);
  const cases = render([], 'ready', true, run, 'experiments');
  assert.match(cases, /Repeat 1 · Failed[^]*?Repeat 2 · Unverified/);
  const partial = { ...run, repeatReadings: run.repeatReadings!.slice(0, 1) };
  const attempts = render([], 'ready', true, partial, 'experiments');
  assert.match(attempts, /Repeat 1 · Failed[^]*?Repeat 2 · No separate result recorded/);
  for (const stage of ['paused', 'validating', 'waiting'] as const) {
    const hidden = render([], stage, true, run, 'acceptance');
    assert.doesNotMatch(hidden, /Failed 1|Unverified 1|Stability across runs|Private|C2|Plan gaps|Independent inputs/);
  }
});

test('observed control results link to the checked criterion without overriding the business verdict', () => {
  const acceptance: Run['acceptance'] = {
    ...reviewWorkspace,
    conditions: [{ id: 'C1', verification: 'scenario', requirement: 'Order', description: 'Cold chain', method: 'Observe',
      status: 'passed', contrasts: [{ comparison: 1, status: 'joint', criterion: 'PrivateCheck' },
        { comparison: 1, status: 'unverified', criterion: 'OtherCheck' }] }],
  };
  const run = { fieldReview: true as const, acceptance, comparisons: [validationCase] };
  const html = render([], 'ready', true, run, 'acceptance');
  assert.match(html, /Independent scenario[^]*?PrivateCheck[^]*?Case 1[^]*?Joint check rejected the control/);
  assert.match(html, /OtherCheck[^]*?Discriminating power unknown/);
  const overview = render([], 'ready', true, run);
  assert.match(overview, /Conditions passed<b>1 \/ 1[^]*?Conditions unresolved<b>0/);
  assert.doesNotMatch(overview, /Failures, regressions or evidence gaps/);
  assert.doesNotMatch(render([], 'paused', true, run, 'acceptance'), /PrivateCheck|OtherCheck|Joint check/);
});

test('business replay and actual tool verification are separate, with explicit export choices and no silent fallback', () => {
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const permissions = { status: 'uncertain' as const, detail: 'No permission probe' };
  const tools = { status: 'fail' as const, detail: 'Tool returned wrong file' };
  const report: DeliveryReport = {
    format: 'lightweight', target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
    formats: [{ format: 'environment', available: false, reason: 'No runtime rights' },
      { format: 'lightweight', available: true, reason: 'External Python' },
      { format: 'standalone', available: false, reason: 'No redistribution rights' }],
    build: pass, install: pass, remove: pass, permissions, tools, task: pass, terminal: pass,
    entries: [{ component: 'ids', entry: 'scripts/main.py', kind: 'python', required: true, tool: tools, permissions }],
  };
  const failure = render([], 'failed', true, { delivery: { report } }, 'delivery');
  assert.match(failure, /Delivery check failed/);
  assert.match(failure, /data-check="tools" data-status="fail"[^]*?data-check="task" data-status="pass"/);
  assert.match(failure, /Tool returned wrong file[^]*?ids\/scripts\/main.py/);
  assert.match(failure, /download\?format=report/);
  assert.doesNotMatch(failure, /format=lightweight|Reinstall verified/);
  const optional = render([], 'ready', true, { delivery: { status: 'ready',
    report: { ...report, entries: [{ ...report.entries[0], required: false }] },
  } }, 'delivery');
  assert.doesNotMatch(optional, /Delivery check failed/);
  assert.match(optional, /Optional[^]*?Tool returned wrong file/);
  const prepared = render([], 'ready', true, {
    downloadUrl: '/api/customization/runs/fixture/download?projectId=a%2Bb',
    delivery: { report: { ...report, tools: pass, entries: [] } },
  }, 'delivery');
  assert.match(prepared, /projectId=a%2Bb&amp;format=lightweight/);
  assert.match(prepared, /projectId=a%2Bb&amp;format=report/);
  const collapsed = prepared.match(/<details(?![^>]*\bopen\b)[^>]*><summary>Unavailable formats[^]*?<\/details>/)?.[0];
  assert.ok(collapsed);
  assert.match(collapsed, /No runtime rights[^]*?No redistribution rights/);
  assert.ok(prepared.indexOf('format=lightweight') < prepared.indexOf(collapsed));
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
      replay: { succeeded: 2, failed: 0, unknown: 1 }, invocation: pass, tool: pass, permissions: pass }],
    attachments: [{ component: 'ids', entry: 'lib/util.py', kind: 'python' }],
  };
  const data: Partial<Run> = { delivery: { status: 'ready', report } };
  const overview = render([], 'ready', true, data);
  assert.match(overview, /Installation checks passed[^]*?Tool checks[^]*?Unverified/);
  const detail = render([], 'ready', true, data, 'delivery');
  assert.match(detail, /Optional[^]*?No call to this entry was confirmed[^]*?Independent output check[^]*?Unverified/);
  assert.match(detail, /Required[^]*?2 succeeded, 0 failed, 1 unknown[^]*?Independent output check[^]*?Passed/);
  assert.match(overview, /Required entries called after installation 1\/1/);
  assert.match(detail, /Terminal isolation[^]*?Passed[^]*?Invocation after installation[^]*?Unverified[^]*?Independent output check[^]*?Unverified/);
  assert.match(detail, /Required[^]*?Invocation after installation[^]*?Passed/);
  assert.match(detail, /Other bundled scripts[^]*?ids\/lib\/util.py/);
  const mixed = { delivery: { status: 'unverified' as const, report: { ...report, entries: [
    { ...report.entries[1], replay: { succeeded: 2, failed: 1, unknown: 0, unrecovered: 1 } },
  ] } } };
  assert.match(render([], 'ready', true, mixed), /Required entries called after installation 1\/1[^]*?Entry failures without recovery, counted per answer 1/);
  assert.match(render([], 'ready', true, mixed, 'delivery'), /Answers with a failed call and no later success 1/);
});

const emptyChecks = { passed: 0, failed: 0, unmeasured: 0, unverified: 0, notApplicable: 0 };
const controls = { verified: 0, joint: 0, indistinguishable: 1, unverified: 0, not_applicable: 0 };
const scenario = { id: 'request', version: 'v1', revision: 1, source: 'user' as const,
  request: 'Reply briefly', materials: 'Return note', capabilities: 'Terminal', retained: 'Private reviewer observations' };
const evidenceReport: NonNullable<Run['evidenceReport']> = {
  pairedCases: [1], development: { ...emptyChecks, passed: 1 }, validation: { ...emptyChecks, unverified: 1 },
  specified: { ...emptyChecks, failed: 1 }, regression: emptyChecks, controls,
  gaps: { selected: ['Missing short request'], baseline: ['No baseline package'], comparison: ['Check not paired'] },
  scenarios: [
    { scenario, tested: [1], scored: [] },
    { scenario: { ...scenario, id: 'additional', request: 'Reply briefly with attachment', source: 'goal' }, tested: [], scored: [] },
  ],
  claims: [{ conditionId: 'C1', subject: 'behavior', status: 'unverified', cases: [1], proofIds: [], controls }],
};
const assessment: NonNullable<Run['assessment']> = {
  baseline: 'unmet', fulfillment: 'unverified', comparison: 'gain', contribution: 'observed',
  gains: 1, losses: 0, publicGains: 1, paired: 1, publicPairs: 1,
  checks: { fixed: 1, regressed: 0, unknown: 0, unchanged: 0 }, unpaired: 1,
};

test('released evidence keeps tested wording, business verdicts, grader controls and paired checks distinct', () => {
  const data: Partial<Run> = {
    assessment, evidenceReport, deliveryReview: true, comparisons: [graded],
    acceptance: { ...reviewWorkspace, conditions: [{ id: 'C1', kind: 'behavior', requirement: 'Concise replies',
      description: 'Short replies on demand', method: 'Count characters', status: 'passed', reason: 'Private reviewer opinion' }] },
  };
  const overview = render([], 'ready', true, data, 'overview');
  for (const text of ['Version under test', '0/1 passed', '1 / 1 passed', 'Inconclusive 1',
    '0 / 1 passed', 'Tested without conclusive grades', 'Exact request not tested', 'Reply briefly with attachment',
    'Missing short request'])
    assert.ok(overview.includes(text), text);
  assert.doesNotMatch(overview, /Private reviewer opinion|No baseline package|Grader checks|Withheld rationale|0 \/ 0/);
  const experiments = render([], 'ready', true, data, 'experiments');
  assert.match(experiments, /Single-version tasks[^]*?No baseline package/);
  assert.match(experiments, /Individual checks[^]*?Paired checks[^]*?data-change="fixed"[^]*?Short answer[^]*?View both answers/);
  assert.doesNotMatch(experiments, /Business requirements|Independent cases with gains 0/);
  const reviewed = { ...data, fieldReview: true as const };
  const summary = render([], 'ready', true, reviewed, 'overview');
  assert.match(summary, /Short replies on demand/);
  assert.doesNotMatch(summary, /Private reviewer opinion/);
  const acceptance = render([], 'ready', true, reviewed, 'acceptance');
  assert.match(acceptance, /Grader checks[^]*?No observable difference[^]*?data-condition="unverified"[^]*?Private reviewer opinion/);
  for (const tab of ['overview', 'experiments', 'acceptance', 'delivery'] as const)
    assert.doesNotMatch(render([], 'paused', true, reviewed, tab), /Private reviewer|No baseline package|Missing short request|Grader checks|Paired checks/);
});

test('the origin of an input does not decide whether its result is required', () => {
  const data: Partial<Run> = { assessment: { ...assessment, fulfillment: 'unmet' },
    opinions: advice('adopt'), comparisons: [graded, graded, graded], evidenceReport: { ...evidenceReport, items: [
      { comparison: 1, scope: 'specified', bucket: 'development', status: 'fail', paired: false, readings: [] },
      { comparison: 2, scope: 'registered', bucket: 'validation', status: 'uncertain', paired: false, readings: [] },
      { comparison: 3, scope: 'exploration', bucket: 'development', status: 'pass', paired: true, readings: [] },
    ] } };
  const html = render([], 'ready', true, data);
  assert.match(html, /Lead agent[^]*?Adopt the candidate/);
  assert.match(html, /Specified and registered checks[^]*?Unmet[^]*?Exploratory trials do not add requirements/);
  assert.match(html, /Case 1 · Public trial[^]*?User-specified check[^]*?Fail[^]*?Registered check[^]*?Exploratory trial[^]*?Pass/);
  assert.doesNotMatch(render([], 'validating', true, data), /Which checks count|User-specified check/);
});

test('only comparable results contribute to the number of pairs in the assessment', () => {
  const html = render([], 'ready', true, {
    assessment, evidenceReport: { ...evidenceReport, pairedCases: [1, 2] },
    comparisons: [graded, { ...graded, candidateVerdict: undefined }],
  }, 'overview');
  assert.match(html, /Pairs with known results 1/);
  assert.doesNotMatch(html, /Pairs with known results 2/);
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

test('delivery distinguishes a checked invocation from an untested output', () => {
  const archiveSha256 = 'a'.repeat(64);
  const pass = { status: 'pass' as const, detail: 'Verified' };
  const skipped = { status: 'not-applicable' as const, detail: 'No output comparison requested' };
  const report: DeliveryReport = {
    archiveSha256, format: 'lightweight', target: { harness: 'codex', version: '1.0.0', platform: 'linux', arch: 'x64' },
    formats: [], build: pass, install: pass, remove: pass, permissions: pass, tools: skipped, task: pass, terminal: pass,
    entries: [{ component: 'ids', entry: 'main.py', kind: 'python', tool: skipped, permissions: pass,
      invocation: pass, source: 'agent', required: true, registered: true, probeSha256: '1'.repeat(64) }],
  };
  const data: Partial<Run> = { delivery: { archiveSha256, report, status: 'ready' } };
  const overview = render([], 'ready', true, data);
  assert.match(overview, /Required entries called after installation 1\/1/);
  const delivery = render([], 'ready', true, data, 'delivery');
  assert.match(delivery, /Invocation after installation[^]*?Passed[^]*?Output of registered check[^]*?No output comparison requested/);
  assert.match(delivery, /Example SHA-256/);
  assert.doesNotMatch(delivery, /Verify components/);
});

const fieldSpace: NonNullable<Run['acceptance']> = {
  ...reviewWorkspace, candidate: 3,
  cases: [{ id: 'hidden-probe', conditionIds: [], purpose: 'Check brevity', comparison: 1,
    draft: { input: { prompt: 'hidden-draft' } } }],
  field: {
    access: [{ at: 2, sections: ['hidden-section'], revision: 'internal-id', links: [] }],
    report: {
      version: 2, revision: 'internal-id',
      findings: [
        { area: 'batch', text: 'Brevity varied on the same input', links: [
          { comparison: 1, side: 'candidate', observation: 'hidden-id' },
          { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-id' },
        ] },
        { area: 'replacement', text: 'One matched gain', links: [{ comparison: 1, side: 'original', observation: 'hidden-id' }] },
      ],
      limitations: ['Longer replies untested'],
      coverage: { cases: 2, inputs: 1, repeats: 1, pairs: 1, pairedCases: [1],
        exceptions: [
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
  fieldReview: true, acceptance: fieldSpace,
  comparisons: [fieldSample],
  evidenceReport,
  assessment: { ...assessment, fulfillment: 'notAssessed', observations: {
    selected: { first: { ...emptyChecks, passed: 1 }, repeats: { ...emptyChecks, unverified: 1 } },
    baseline: { first: { ...emptyChecks, failed: 1 }, repeats: emptyChecks },
  } },
};

test('file reuse identifies the source without changing measured pairs or independent checks', () => {
  const acceptance = structuredClone(fieldSpace);
  const coverage = acceptance.field!.report!.coverage;
  coverage.measured = { original: [], candidate: [] };
  for (const [from, label] of [
    ['development', 'Used in development'], ['review', 'Used in a prior review'], ['reserved', 'Used by another case in this review'],
  ] as const) {
    coverage.reusedFiles = [{ comparison: 1, from }];
    const html = render([], 'ready', true, { ...fieldRun, acceptance }, 'acceptance');
    assert.match(html, /Matched pairs 1[^]*?Graded 0[^]*?Cases reusing the same files 1[^]*?Case 1/);
    assert.ok(html.includes(label));
    assert.doesNotMatch(html, /hidden-|internal-id/);
  }
});

test('independent findings stay distinct from recorded outcomes and omit empty categories', () => {
  for (const tab of ['overview', 'acceptance'] as const) {
    const html = render([], 'ready', true, fieldRun, tab);
    assert.match(html, /Independent review[^]*?Tested revision 3[^]*?Longer replies untested/);
    assert.match(html, /Cases 2[^]*?Distinct inputs 1[^]*?Same-input repeats 1[^]*?Matched pairs 1/);
    assert.match(html, /Counterexamples and unresolved results[^]*?Failed 1[^]*?Case 1 \/ Starting version \/ First answer[^]*?Unknown 1/);
    assert.match(html, /This batch[^]*?Brevity varied[^]*?Replacement[^]*?One matched gain/);
    assert.doesNotMatch(html, /Old selection text|No conditions recorded|Planned conditions|No progress recorded|hidden-|internal-id/);
    if (tab === 'overview') assert.match(html, /Specified and registered checks[^]*?Candidate[^]*?Not assessed[^]*?Starting version[^]*?Unmet[^]*?Missing short request/);
    if (tab === 'overview') assert.match(html, /Pairs with known results 1[^]*?Candidate first scored answers[^]*?1 \/ 1 passed[^]*?Candidate repeats[^]*?Inconclusive 1[^]*?Starting version first scored answers/);
  }
});

test('one delivery review links its criteria and answer evidence while preserving access restrictions', () => {
  const acceptance: NonNullable<Run['acceptance']> = {
    ...fieldSpace,
    conditions: [{ id: 'C1', requirement: 'Keep rows', description: 'Retain empty rows', method: 'Compare the outputs',
      status: 'unverified', reason: 'Row count differs', proofIds: ['P1'] }],
    proofs: [{ id: 'P1', at: 2, kind: 'comparison', comparison: 1, conditionIds: ['C1'], status: 'uncertain',
      summary: 'Row check needs confirmation' }],
  };
  const show = (space: typeof acceptance) => render([], 'ready', true, { ...fieldRun, acceptance: space }, 'acceptance');
  const html = show(acceptance);
  assert.match(html, /Independent review by the acceptance agent[^]*?Longer replies untested/);
  assert.match(html, /Retain empty rows[^]*?Compare the outputs[^]*?aria-controls="customization-case-1"[^]*?Row check needs confirmation/);
  assert.equal(html.match(/Row check needs confirmation/g)?.length, 1);
  const absent = show({ ...acceptance, field: {} });
  assert.doesNotMatch(absent, /Retain empty rows|Row count differs|Row check needs confirmation/);
  const withheld = show({ ...acceptance, field: { withheld: true } });
  assert.match(withheld, /Some text was omitted due to access boundaries/);
  assert.doesNotMatch(withheld, /Retain empty rows|Row count differs|Row check needs confirmation|Longer replies untested/);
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

test('contradictory signed advice without citations does not become a service verdict', () => {
  const html = render([], 'ready', true, { ...fieldRun, opinions: [
    ...advice('keep')!,
    { id: 'reviewer-2', author: 'reviewer', purpose: 'replacement', source: 'field_finding', action: 'replace',
      condition: 'Short replies', text: 'Reviewer favors candidate.' },
  ] });
  assert.match(html, /Lead agent[^]*?Keep the original[^]*?Acceptance agent[^]*?Switch to the candidate[^]*?Short replies[^]*?Reviewer favors candidate/);
  assert.doesNotMatch(html, /Replacement undecided|Conflicting replacement views|No finding reported/);
});

test('trial scope notes link to the corresponding input and goal lines', () => {
  for (const [kind, line, label] of [
    ['input', 2, 'did not trigger the relevant condition'],
    ['prompted', 1, 'Some steps were suggested'],
  ] as const) {
    const review = { status: 'accept' as const, reason: '', scopeLimits: [{ kind, goalLines: [line] }] };
    const run: Partial<Run> = { ...fieldRun, goal: 'First\nSecond', comparisons: [{ ...graded, review }] };
    const html = render([], 'ready', true, run, 'experiments');
    assert.ok(html.includes(label));
    assert.ok(html.includes('Goal line ' + line));
    assert.ok(!html.includes('Goal line ' + (3 - line)));
  }
});

test('resumable or incomplete field reviews keep the design and findings out of the DOM', () => {
  for (const stage of ['validating', 'waiting', 'paused', 'failed', 'cancelled', 'ready'] as const) {
    const acceptance = stage === 'ready' ? { ...fieldSpace, status: 'running' as const } : fieldSpace;
    for (const tab of ['overview', 'acceptance', 'experiments'] as const) {
      const html = render([], stage, true, { ...fieldRun, acceptance }, tab);
      assert.doesNotMatch(html, /Withheld|Check quiet replies|Extra characters|Use for short replies|Trial coverage|Brevity varied|Longer replies|hidden-|internal-id/);
    }
  }
});

const fieldGrades = {
  ...fieldSpace.field!.report!,
  recordedTools: { requestedAnswers: 4, computations: 3, currentResults: 1, includedAnswers: 2 },
  coverage: { ...fieldSpace.field!.report!.coverage, exceptions: [
    { comparison: 1, side: 'candidate', state: 'fail' },
    { comparison: 1, side: 'candidate', repeat: 1, state: 'unknown' },
  ] },
  disputes: [{ link: { comparison: 1, side: 'candidate', observation: 'hidden-observation' } }],
} satisfies NonNullable<NonNullable<typeof fieldSpace.field>['report']>;
const reviewedRun = {
  ...fieldRun,
  acceptance: { ...fieldSpace, field: { ...fieldSpace.field, report: fieldGrades } },
  assessment: { ...fieldRun.assessment!, comparison: 'loss', gains: 0, losses: 1, observations: {
    selected: { first: { ...emptyChecks, failed: 1 }, repeats: { ...emptyChecks, unverified: 1 } },
    baseline: { first: { ...emptyChecks, passed: 1 }, repeats: emptyChecks },
  } },
} satisfies Partial<Run>;

test('field review shows outstanding objections and recorded calculations', () => {
  for (const tab of ['overview', 'acceptance'] as const) {
    const html = render([], 'ready', true, reviewedRun, tab);
    assert.match(html, /Independent trial enabled[^]*?Results cover the tested inputs[^]*?No assessment of the agreed checks/);
    assert.match(html, /Outstanding grading objections 1/);
    assert.match(html, /Records requested 4[^]*?Offline Python calculations 3[^]*?Complete results for current submissions 1[^]*?Distinct answers supplied to those calculations 2/);
    assert.doesNotMatch(html, /hidden-|internal-id|aria-controls="customization-case-2-/);
  }
});

test('an objection flags the disputed answer while preserving the recorded grade', () => {
  const html = render([], 'ready', true, reviewedRun, 'experiments');
  assert.match(html, /Grade disputed[^]*?data-verdict="uncertain"[^]*?Outstanding grading objections 1[^]*?Recorded grade/);
  assert.doesNotMatch(html, /hidden-|internal-id/);
});

test('reviewed grades respect release and field mode boundaries', () => {
  const data = reviewedRun;
  const html = render([], 'ready', true, data, 'acceptance');
  assert.match(html, /Grading review[^]*?aria-controls="customization-case-1-candidate-repeat-1"/);
  for (const tab of ['experiments', 'overview', 'acceptance'] as const) {
    const secret = /Outstanding grading objections|Grade disputed|Offline Python calculations|hidden-observation/;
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
    { comparison: 1, side: 'candidate', repeat: 1, recorded: 'unknown',
      calculationIds: [3, 7], files: { declared: 2, withCriteria: 0, inventory: 'uncertain' } },
    { comparison: 1, side: 'candidate', recorded: 'pass', calculationIds: [3] },
    { comparison: 1, side: 'original', recorded: 'fail', calculationIds: [],
      files: { declared: 2, withCriteria: 1, inventory: 'absent' } },
  ],
  disputes: [{ link: { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-note' },
    ungraded: true }],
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

test('current restrictions stay attached to the cited side, attempt and criterion', () => {
  const link = observedReport.disputes![0].link;
  const first = { ...link, repeat: undefined, criterion: 'currency' };
  const data = observedRun({
    ...observedReport,
    disputes: [
      { link, scope: 'criterion', state: 'current', reason: 'Repeat only' },
      { link: first, scope: 'answer', state: 'historical', reason: 'Earlier submission' },
      { link: first, scope: 'criterion', state: 'pending_review' },
    ],
    findings: [{ ...observedReport.findings[0], links: [first, link], notices: ['Affected criterion'] }],
  });
  const html = render([], 'ready', true, { ...data, evidenceReport: { ...evidenceReport, items: [
    { comparison: 1, bucket: 'specified', paired: false, readings: [], status: 'uncertain', disputed: true,
      recorded: 'pass', postHoc: 'observation', reused: true },
  ] } }, 'overview');
  assert.match(html, /Outstanding grading objections 1/);
  assert.match(html, /Answers pending review 1/);
  assert.match(html, /Different execution[^]*?Whole answer[^]*?Earlier submission/);
  assert.match(html, /Criterion ID withheld[^]*?Repeat only/);
  assert.match(html, /Affected criterion[^]*?First answer \/ Criterion currency[^]*?Repeat 1/);
  assert.match(html, /Recorded grade Pass[^]*?Reused evidence[^]*?Post-answer observation[^]*?Outside comparison/);
  assert.doesNotMatch(html, /hidden-|internal-id/);
});

test('each observation is tied to its answer, including a shared calculation and a repeat without content criteria', () => {
  const html = render([], 'ready', true, observedRun(), 'acceptance');
  assert.match(html, /Evidence by answer[^]*?Verified submissions 3[^]*?Notes on ungraded checks 1/);
  assert.match(html, /Reviewer’s view on this statement only[^]*?Meets the stated requirements[^]*?Fits the short format/);
  assert.match(html, /Reviewer’s view on this statement only[^]*?Undetermined[^]*?Other formats are untested/);
  assert.doesNotMatch(html, /Grade disputed|Outstanding grading objections|still disputes|Falls short|hidden-|internal-id/);
  const items = html.split('<li class="hg-review-answer').slice(1).map(item => item.split('</li>')[0]);
  assert.equal(items.length, 3);
  assert.match(items[0], /Case 1 \/ Starting version \/ First answer[^]*?System result in this report Failed/);
  assert.match(items[0], /Files with a reference or explicit criterion 1\/2[^]*?Original delivery check No record/);
  assert.doesNotMatch(html, /Sections returned in full by the tool|what the reviewer read/);
  assert.match(items[0], /Offline calculation IDs None recorded/);
  assert.match(items[1], /Case 1 \/ Candidate \/ First answer[^]*?System result in this report Passed/);
  assert.match(items[1], /Offline calculation IDs #3/);
  assert.doesNotMatch(items[1], /Original delivery check|explicit criterion|#7|Reviewer notes/);
  assert.match(items[2], /Case 1 \/ Candidate \/ Repeat 1[^]*?System result in this report Undetermined/);
  assert.match(items[2], /Files with a reference or explicit criterion 0\/2[^]*?Original delivery check Uncertain/);
  assert.match(items[2], /Offline calculation IDs #3, #7/);
  assert.match(items[2], /Reviewer notes on ungraded checks 1/);
});

test('Chinese review copy distinguishes file coverage, blind spots and the limited scope of the reviewer’s judgment', async () => {
  const { module: { default: View } } = await importView('zh');
  const report: FieldReport = { ...observedReport, findings: [
    ...observedReport.findings, { area: 'batch', text: '长度超限', assessment: 'violates', links: [] },
  ] };
  const html = render([], 'ready', true, observedRun(report), 'overview', View);
  assert.match(html, /逐份核对材料[^]*?已核实提交记录 3[^]*?未判定项的补充意见 1/);
  assert.match(html, /不能据此确认文件已交齐/);
  assert.match(html, /记录无法证明程序实际使用了答卷，也不能保证核算结果正确/);
  assert.match(html, /本次系统检查 未判定[^]*?有参考或明确判项的文件 0\/2[^]*?交付判项原结果 不确定/);
  assert.match(html, /离线核算编号 #3、#7/);
  assert.doesNotMatch(html, /完整返回的区段|验收者读过材料/);
  assert.match(html, /验收者对本条的判断[^]*?未达标[^]*?长度超限/);
  assert.doesNotMatch(html, /仍有判分异议|有异议|hidden-|internal-id/);
});

test('reviewer notes preserve case grades and paired checks', () => {
  for (const disputes of [undefined, observedReport.disputes]) {
    const data = observedRun({ ...observedReport, disputes });
    const html = render([], 'ready', true, data, 'experiments');
    assert.match(html, /Paired checks[^]*?data-change="fixed"/);
    assert.match(html, /System result in this report Failed[^]*?System result in this report Passed/);
    assert.match(html, /How to interpret this evidence/);
    assert.doesNotMatch(html, /Grade disputed|hidden-/);
  }
  const link = observedReport.disputes![0].link;
  const mixed = observedRun({ ...observedReport, disputes: [...observedReport.disputes!, { link }] });
  const html = render([], 'ready', true, mixed);
  assert.match(html, /Outstanding grading objections 1[^]*?Notes on ungraded checks 1/);
  assert.match(html, /Outstanding grading objections 1[^]*?Reviewer notes on ungraded checks 1/);
  assert.doesNotMatch(html, /Outstanding grading objections 2/);
});

test('per-answer evidence separates current results from the original delivery check and grading objections', () => {
  const data = observedRun({
    ...fieldGrades, observations: [
      { comparison: 1, side: 'candidate', recorded: 'fail', calculationIds: [],
        files: { declared: 1, withCriteria: 1, inventory: 'pass' } },
      { comparison: 1, side: 'candidate', repeat: 1, recorded: 'conflict', calculationIds: [],
        files: { declared: 0, withCriteria: 0, inventory: 'fail' } },
    ],
  });
  const html = render([], 'ready', true, data);
  assert.match(html, /System result in this report Failed[^]*?Original delivery check Passed/);
  assert.match(html, /System result in this report Conflicting evidence[^]*?No files declared[^]*?Original delivery check Failed/);
  assert.match(html, /Outstanding grading objections 1/);
  assert.doesNotMatch(html, /0\/0|hidden-/);
});

test('answer evidence links to the current repeat and requires a completed, released review', () => {
  const data = observedRun();
  const html = render([], 'ready', true, data, 'acceptance');
  assert.match(html, /Evidence by answer[^]*?aria-controls="customization-case-1-candidate-repeat-1"[^]*?#3, #7/);
  assert.equal(html.match(/Evidence by answer/g)?.length, 1);
  const hidden = /Evidence by answer|System result in this report|Reviewer notes|#3, #7|Reviewer’s view on this statement only|hidden-note/;
  for (const tab of ['overview', 'acceptance', 'experiments'] as const) {
    assert.doesNotMatch(render([], 'ready', true, fieldRun, tab), hidden);
    assert.doesNotMatch(render([], 'paused', true, data, tab), hidden);
    assert.doesNotMatch(render([], 'ready', true, { ...data, fieldReview: undefined }, tab), hidden);
    assert.doesNotMatch(render([], 'ready', true, { ...data,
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
      archived: true,
    },
    outboundPolicy: { remoteModel: true, toolNetwork: false, hostedSearch: false },
    versionKind: 'bare',
    skill: undefined,
    skills: [],
    selectionReview: bareReview,
  }, 'overview');
  assert.match(html, /Read-only snapshot archive[^]*?Explicit reuse requires current permission/);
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
    selectionReview: { ...bareReview, bare: false, targetId: 'fixture', archiveSha256, candidate: 1 },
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

  const denied = { allowed: false, reason: 'Material permission revoked', code: 'blocked' } as const;
  const failed = render([], 'ready', true, {
    ...blockedRun,
    publicationBlocked: undefined,
    delivery: {
      ...blockedRun.delivery!,
      distributionRestricted: { reason: 'Third-party trial-only component' },
    },
    operationPermissions: {
      ...blockedRun.operationPermissions!,
      isolatedUse: denied, selectForProject: denied, selfDownload: denied, shareProject: denied,
      releasePublic: denied, useAsBaselineExplicit: denied, useAsBaselineAuto: denied,
    },
  }, 'delivery');
  assert.match(failed, /Project selection · Restricted[^]*?Project sharing · Restricted/);
  assert.match(failed, /Third-party trial-only component/);
  assert.doesNotMatch(failed, /Open workbench|id="tryout-open"|id="customization-activate"|id="customization-download"/);
  assert.match(failed, /format=report/);

  const unverified = { status: 'uncertain' as const, detail: 'No invocation recorded' };
  const needsCall = { allowed: false, reason: 'Call required for selection', code: 'unverified' };
  const incomplete: Partial<Run> = {
    ...blockedRun, publicationBlocked: undefined,
    delivery: { archiveSha256, status: 'unverified', report: {
      ...report, tools: unverified, task: { status: 'not-applicable', detail: 'No business check requested' },
      entries: [{ component: 'test', kind: 'python', entry: 'tool.py', required: true, permissions: pass, tool: unverified }],
    } },
    operationPermissions: {
      ...blockedRun.operationPermissions!, selfDownload: { allowed: true }, selectForProject: needsCall,
      shareProject: needsCall, releasePublic: needsCall,
    },
  };
  const summary = render([], 'ready', true, incomplete);
  assert.match(summary, /id="customization-redeliver"/);
  assert.match(summary, /Installation checks incomplete[^]*?Business checks after installation Not tested[^]*?Required entries called after installation 0\/1/);
  const details = render([], 'ready', true, incomplete, 'delivery');
  assert.match(details, /Call required for selection[^]*?Open workbench[^]*?Personal download · Allowed[^]*?Project selection · Restricted/);
  assert.match(details, /Download ZIP[^]*?Invocation after installation[^]*?Unverified/);
  assert.doesNotMatch(details, /id="customization-activate"/);
});

test('an archived run without a bundle still has a report', () => {
  const archived: Partial<Run> = {
    downloadUrl: undefined,
    operationPermissions: {
      isolatedUse: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      selfDownload: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      reportDownload: { allowed: true },
      selectForProject: { allowed: false, reason: 'Target baseline missing', code: 'missing_target' },
      shareProject: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      releasePublic: { allowed: false, reason: 'No bundle', code: 'no_bundle' },
      useAsBaselineAuto: { allowed: false, reason: 'Snapshot archived', code: 'blocked' },
      useAsBaselineExplicit: { allowed: true },
    },
  };
  const unchangedDelivery = render([], 'unchanged', true, { ...archived, comparisons: [graded] }, 'delivery');
  assert.match(unchangedDelivery, /format=report/);
  assert.match(unchangedDelivery, /Target baseline missing/);
  assert.doesNotMatch(unchangedDelivery, /id="customization-activate"|id="customization-download"/);
});

test('selection displays the actual target, both opinions and limitations separately from installation', () => {
  const selectionReview: NonNullable<Run['selectionReview']> = {
    previous: 'old-choice', targetId: 'tested-package', harness: 'codex', harnessVersion: '1.0.0',
    candidate: 3, bare: false, fingerprint: 'a'.repeat(64), archiveSha256: 'b'.repeat(64),
    technical: {
      target: { harness: 'codex', version: '1.0.0', arch: 'x64', platform: 'linux' },
      checks: { build: 'pass', install: 'pass', remove: 'pass', terminal: 'pass', permissions: 'pass' },
      usageUnknown: ['extras'],
      entries: [
        { component: 'draw', entry: 'draw.py', kind: 'python', required: true, invocation: 'uncertain', permissions: 'pass', tool: 'uncertain' },
        { component: 'send', entry: 'send.py', kind: 'python', required: false, invocation: 'pass', permissions: 'pass', tool: 'fail' },
      ],
    },
    limitations: ['Unmeasured edge case'], advice: [{ runId: 'fixture', opinions: advice('keep')! }, {
      runId: 'other', opinions: [{ id: 'reviewer-1', purpose: 'replacement', author: 'reviewer', source: 'field_finding',
        text: 'Prefer the candidate', action: 'replace' }],
    }],
  };
  const html = render([], 'ready', true, {
    restored: true, selectionReview, baselineLimitations: ['Baseline invocation missing'], selectionReceipts: [
      { id: 1, at: 100, requested: 'fixture', previous: null, selected: 'historical-package', bare: false },
    ],
  });
  assert.match(html, /Lead agent[^]*?Keep the original[^]*?old-choice[^]*?tested-package[^]*?Tested revision #3/);
  assert.match(html, /SHA-256 b{64}[^]*?View source run[^]*?Acceptance agent[^]*?Switch to the candidate/);
  assert.match(html, /Script usage unspecified · extras/);
  assert.match(html, /Required entry draw\/draw.py[^]*?Invocation uncertain[^]*?Other entry send\/send.py[^]*?Output fail/);
  assert.match(html, /Baseline delivery limitation · Baseline invocation missing/);
  assert.match(html, /Unmeasured edge case[^]*?default baseline[^]*?verification results stay unchanged[^]*?id="customization-activate"[^]*?Confirm selection/);
  assert.match(html, /Project selection history[^]*?historical-package/);
  assert.match(html, /id="customization-opinion-editor"[^]*?Add evidence, object or correct your own opinion/);
});

test('the overview retains conditional advice, attributed corrections and withheld states', () => {
  const base = fieldSpace.field!.report!;
  const report: typeof base = {
    ...base,
    version: 2,
    findings: [
      { id: 'F-1', area: 'reuse', action: 'use', condition: 'Short invoices', text: 'Candidate handles short invoices cleanly.', links: [base.findings[0].links[0]] },
      { id: 'F-2', area: 'reuse', action: 'trial', condition: 'Long ledgers', text: 'Original finding text on long ledgers preserved.', links: [base.findings[0].links[0]], notices: ['Cited answer missing on case #1'] },
      { id: 'F-3', area: 'reuse', action: 'use', condition: 'Legacy exports', text: 'Original finding text on legacy exports preserved.', links: [base.findings[1].links[0]], supersededBy: 'rev-1' },
      { id: 'F-4', area: 'reuse', action: 'avoid', text: 'Secret token path', links: [base.findings[0].links[0]], withheld: 'Redacted by access boundary' },
      { id: 'F-5', area: 'replacement', action: 'replace', condition: 'Short invoices', text: 'Switch for short invoices.', links: [base.findings[0].links[0], base.findings[1].links[0]] },
      { id: 'F-6', area: 'replacement', action: 'split', condition: 'Mixed batches', text: 'Original split advice text preserved.', links: [base.findings[0].links[0], base.findings[1].links[0]], notices: ['Cited criterion unavailable'] },
    ],
  };
  const html = render([], 'ready', true, {
    ...fieldRun,
    acceptance: { ...fieldSpace, field: { report } },
    opinions: [
      ...report.findings.map(item => ({
        ...item, id: item.id!, author: 'reviewer' as const, purpose: item.area, source: 'field_finding' as const,
      })),
      { id: 'rev-2', author: 'planner', purpose: 'note', rebuts: 'rev-1', text: 'Planner notes remaining edge cases.', source: 'opinion_revision' },
      { id: 'rev-1', author: 'reviewer', purpose: 'reuse', supersedes: 'F-3', action: 'avoid', condition: 'Legacy exports', text: 'Reviewer corrected legacy export scope.', source: 'opinion_revision' },
    ],
  }, 'overview');

  assert.match(html, /Short invoices/);
  assert.match(html, /Long ledgers[^]*?Cited answer missing on case #1/);
  assert.match(html, /Corrected by author[^]*?rev-1[^]*?Legacy exports/);
  assert.match(html, /Mixed batches[^]*?Cited criterion unavailable/);
  assert.match(html, /Original finding text on long ledgers preserved/);
  assert.match(html, /Original finding text on legacy exports preserved/);
  assert.match(html, /Original split advice text preserved/);
  assert.match(html, /Redacted by access boundary/);
  assert.doesNotMatch(html, /Secret token path/);
  assert.match(html, /Acceptance agent[^]*?Supersedes[^]*?F-3[^]*?Do not use for now[^]*?Reviewer corrected legacy export scope/);
  assert.match(html, /Lead agent[^]*?Rebuts[^]*?rev-1[^]*?Planner notes remaining edge cases/);
  assert.match(html, /id="customization-outcome"[^]*?data-opinion="F-2"/);
});

test('FieldChecks renders dispute cite, criterion, and reason on released field reports while hiding internal observation IDs', async () => {
  const report: FieldReport = {
    ...observedReport,
    disputes: [
      {
        link: { comparison: 1, side: 'candidate', observation: 'hidden-obs-dispute-1' },
        cite: 'E1C',
        criterion: 'Q2',
        reason: 'Output preserves exact currency rounding despite trailing whitespace.',
      },
      {
        link: { comparison: 1, side: 'candidate', repeat: 1, observation: 'hidden-obs-ungraded-1' },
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
    assert.doesNotMatch(html, /hidden-obs-dispute-1|hidden-obs-ungraded-1/);
  }
  const experimentsHtml = render([], 'ready', true, data, 'experiments');
  assert.match(experimentsHtml, /Grading dispute \(E1C\)[^]*?Criterion Q2[^]*?Output preserves exact currency rounding despite trailing whitespace\./);
  assert.doesNotMatch(experimentsHtml, /hidden-obs-dispute-1|hidden-obs-ungraded-1/);
  const { module: { default: ZhView } } = await importView('zh');
  const zhHtml = render([], 'ready', true, data, 'acceptance', ZhView);
  assert.match(zhHtml, /判分分歧 \(E1C\)[^]*?判项 Q2[^]*?Output preserves exact currency rounding despite trailing whitespace\./);
  assert.match(zhHtml, /未判定补充 \(E1CR1\)[^]*?判项 @delivery[^]*?Delivered files cover the checklist even without a content rubric\./);
  assert.doesNotMatch(zhHtml, /hidden-obs-/);

  const unreleased = render([], 'paused', true, data, 'acceptance');
  assert.doesNotMatch(unreleased, /Output preserves exact currency rounding|Delivered files cover the checklist|hidden-obs-/);
});

test('stopping without a target, a starting harness and a bare candidate have distinct controls', () => {
  const stopped = render([], 'unchanged', true, { stoppedWithoutTarget: true, baselineId: 'old' }, 'delivery');
  assert.match(stopped, /Run ended without a selected version/);
  assert.doesNotMatch(stopped, /Starting version retained|customization-activate|Baseline assessed/);
  const starting = render([], 'unchanged', true, {}, 'delivery');
  assert.match(starting, /Starting version retained/);
  assert.doesNotMatch(starting, /customization-activate/);
  const candidate = render([], 'unchanged', true, { versionKind: 'bare', skills: [], selectionReview: bareReview }, 'delivery');
  assert.match(candidate, /Use bare harness/);
  assert.match(candidate, /bare harness was tested as a candidate/);
  assert.doesNotMatch(candidate, /Starting version retained/);
});

test('trial decisions remain separate from delivery advice and evidence links check execution IDs', () => {
  const html = render([], 'ready', true, {
    ...fieldRun, policy: 'trial', recommendationRequest: 'none',
    comparisons: [{ ...fieldSample, executionIds: { candidate: 'current' } }],
    opinions: [{
      id: 'op-1', author: 'reviewer', text: 'Short tasks', purpose: 'reuse', source: 'field_finding',
      measurements: [{ side: 'original', executionId: 'before', status: 'fail' }],
      limitations: ['Only cited conditions'], counterexamples: [
        { comparison: 1, side: 'candidate', executionId: 'current', status: 'fail' },
        { comparison: 1, side: 'candidate', executionId: 'older', status: 'uncertain' },
      ],
    }],
  });
  assert.match(html, /Acceptance agent[^]*?Short tasks[^]*?No recommendation requested/);
  assert.match(html, /Cited measurements 1[^]*?Failed[^]*?before \/ Starting version[^]*?Failed measurement/);
  assert.match(html, /Only cited conditions[^]*?Failed measurement[^]*?aria-controls="customization-case-1-candidate"[^]*?Unresolved evidence[^]*?Unavailable/);
  assert.doesNotMatch(html, /Old selection text/);
});

test('opinion citations open the authorized observation or installed submission by execution', () => {
  const trial: Comparison = { ...graded, caseId: 'brief', executionIds: { candidate: 'installed' } };
  const link = { sample: 2, repetition: 2, caseId: 'brief', reinstallExecutionId: 'installed', status: 'pass' as const };
  const run: Partial<Run> = {
    selectedAttempt: 3,
    publicObservations: [{ ...observation, caseId: 'list', repeatOf: { execution: 'first', ordinal: 1 } }],
    executionHistory: [{ ...execution, trialSubmission: 'verified' },
      { ...execution, id: 'installed', scope: 'installation', trialSubmission: 'verified' }],
    delivery: {
      history: [{ candidate: 3 }, {
        candidate: 3, reused: [{ sample: 1, from: 1 }], trials: [trial], trialLinks: [{ ...link, origin: 'fresh' }],
      }],
      candidate: 3, trials: [graded, trial], reused: [{ sample: 2, from: 2 }],
      trialLinks: [{ ...link, origin: 'reusedGrade' }],
    },
    opinions: [{
      id: 'op', author: 'user', purpose: 'note', source: 'opinion_revision', text: 'Check both',
      evidenceRefs: [{ executionId: execution.id, candidate: 3, caseId: 'list' }, { executionId: 'installed', caseId: 'brief' }],
    }],
  };
  const html = render([], 'ready', true, run);
  assert.match(html, /<option value="answer-1">Observation 1[^<]*list[^<]*Candidate #3[^<]*Repeat 1/);
  assert.equal(html.match(/<option value="installed">/g)?.length, 1);
  assert.match(html, /aria-controls="customization-observation-1"/);
  assert.match(html, /aria-controls="customization-installation-2-2">Reinstall #2[^<]*brief[^<]*Answer 2/);
  assert.match(render([], 'ready', true, run, 'experiments'), /id="customization-observation-1"/);
  assert.match(render([], 'ready', true, run, 'delivery'), /id="customization-installation-2-2"/);
  const withdrawn = render([], 'ready', true, { ...run, executionHistory: [execution] });
  assert.doesNotMatch(withdrawn, /<option value="(installed|answer-1)"|aria-controls="customization-(observation|installation)-/);
});

test('a shared closing reply appears with every addressed message and leaves later messages separate', () => {
  const html = render([], 'ready', true, { conversation: {
    revision: 1, closingCutoffSequence: 2, messages: [
      ...['Use A', 'Keep B'].map((text, i) => ({
        runId: 'fixture', id: 'm' + i, text, createdAt: i + 1, sequence: i + 1, state: 'answered' as const,
        reply: 'A and B confirmed', influencedDecision: 'Both included',
      })),
      { runId: 'fixture', id: 'm3', text: 'Also C', createdAt: 3, sequence: 3, state: 'received', afterClosingCutoff: true },
    ],
  } });
  assert.match(html, /Use A[^]*?Both included[^]*?A and B confirmed[^]*?Keep B[^]*?Both included[^]*?A and B confirmed/);
  assert.match(html, /Follow-up only, excluded from this version[^]*?Also C/);
  assert.equal(html.match(/A and B confirmed/g)?.length, 2);
});

test('requested trials, missing repeats and failed executions remain distinct from observations and scores', () => {
  const data: Partial<Run> = {
    commissionProgress: { gaps: ['The extra answer is missing'], requirements: [{
      quote: 'Try two examples', scope: 'all', side: 'selected', unit: 'inputs', inputs: 1, count: 2, repeats: 0,
      answered: 1, required: 2, observed: 1, passed: 0, failed: 0, unverified: 0, missing: 1,
      reused: 0, unresolved: 0, incomparable: 0, executions: [
        { caseId: 'first', sourceRunId: 'trial', executionId: 'e1', repeat: 0, side: 'original', reused: false, status: 'observed' },
      ],
    }] },
    comparisons: [graded], repairTargetCaseId: 'fault', evidenceReport: {
      ...evidenceReport, commissioned: [
        { groupId: 'main', caseId: 'observe', comparison: 1, side: 'selected', mode: 'observe', mandatory: true, repeats: 2,
          versions: [{ side: 'candidate', first: 'observed', repeats: 1, missingRepeats: 1 }] },
        { groupId: 'extra', caseId: 'fault', side: 'both', mode: 'grade', mandatory: true, repeats: 0, incomparable: true,
          versions: [{ side: 'original', first: 'error', repeats: 0, missingRepeats: 0 },
            { side: 'candidate', first: 'missing', repeats: 0, missingRepeats: 0 }] },
      ], publicAttempts: [{ example: 1, candidate: 0, sourceRunId: 'source', caseId: 'fault', executionId: 'request-1', status: 'failed', side: 'original' }],
    },
  };
  const html = render([], 'ready', true, data);
  assert.match(html, /Try two examples[^]*?Inputs 1\/2[^]*?Answers 1\/2[^]*?Observed 1[^]*?Missing 1[^]*?trial\/e1[^]*?The extra answer is missing/);
  assert.match(html, /Observe only[^]*?First answer Observed[^]*?Recorded repeats 1[^]*?Missing repeats 1/);
  assert.match(html, /Reported failure[^]*?Both versions[^]*?Execution failed[^]*?First answer Missing[^]*?No comparable pair/);
  assert.match(html, /Public trial executions 1[^]*?Failed[^]*?request-1/);
  assert.doesNotMatch(render([], 'paused', true, data, 'overview'), /Public trial executions|request-1/);
});

test('a comparison without a locked version shows the actual totals of each draft', () => {
  const request: NonNullable<Run['commissionProgress']>['requirements'][number] = {
    quote: 'Compare versions', scope: 'all', side: 'both', unit: 'inputs', inputs: 0, count: 1, repeats: 0,
    answered: 0, required: 0, observed: 0, passed: 0, failed: 0, unverified: 0, missing: 0,
    reused: 0, unresolved: 0, incomparable: 0, executions: [],
  };
  const html = render([], 'unchanged', true, {
    stoppedWithoutTarget: true,
    commissionProgress: { gaps: [], requirements: [{ ...request, byCandidate: true }],
      candidates: [{ candidate: 1, requirements: [
        { ...request, candidate: 1, inputs: 1, answered: 2, required: 2, observed: 2 },
      ] }] },
  });
  assert.match(html, /Compare versions[^]*?Reported per candidate[^]*?Candidate #1[^]*?Answers 2\/2/);
  assert.doesNotMatch(html, /Answers 0\/0|Missing 1/);
});
