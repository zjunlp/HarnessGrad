import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport } from 'vite';
import type { Attempt, Comparison, Run, Skill } from '../../../../../customization/contract';
import { cellStatus, changedFiles, referenceRevision, versionGrid, versionPair, versionUsage } from './versions.ts';

const { module: { CustomizationVersions, VersionSummary } } = await runnerImport<typeof import('./CustomizationVersions')>(
  fileURLToPath(new URL('./CustomizationVersions.tsx', import.meta.url)), {
    plugins: [{
      name: 'versions-ssr',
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

const skill: Skill = { name: 'sort', markdown: 'Route', summary: 'Sort', files: { 'scripts/main.py': 'first' } };
function trial(prompt: string, output: string, pass: boolean): Comparison {
  return {
    kind: 'development', source: 'user',
    check: { label: prompt, purpose: 'Sort', prompt, expected: 'yes', match: 'exact' },
    original: { output: 'baseline', durationMs: 30, skillRead: false },
    originalVerdict: { status: 'fail', reason: 'Incomplete' },
    candidate: { output, durationMs: 60, skillRead: true },
    candidateVerdict: { status: pass ? 'pass' : 'fail', reason: 'Checked' },
  };
}
function attempt(...comparisons: Comparison[]): Attempt {
  return { skills: [skill], reason: 'Sort out postal codes', changes: ['Add sorting'], comparisons };
}
const first = trial('Parcel', 'yes', true);
const second = trial('Parcel', 'no', false);
const extra = trial('Letter', 'yes', true);
const hidden: Comparison = { ...trial('Private check', 'hidden answer', true), kind: 'validation' };
const empty = { passed: 0, failed: 0, unmeasured: 0, unverified: 0, notApplicable: 0 };
const evidenceReport: NonNullable<Run['evidenceReport']> = {
  pairedCases: [1], development: { ...empty, passed: 1 }, validation: empty, specified: empty, regression: empty,
  controls: { verified: 0, joint: 0, indistinguishable: 0, unverified: 0, not_applicable: 0 },
  gaps: { selected: [], baseline: [], comparison: [] }, scenarios: [], claims: [],
};
const run: Run = {
  id: 'run', goal: 'Sort', title: 'Route', stage: 'ready', mode: 'offline', createdAt: 1, updatedAt: 2,
  harnessVersion: 'test', planner: 'fixture', actor: 'fixture', activities: [],
  comparisons: [first, hidden, extra], selectedAttempt: 2,
  contrasts: [{ candidate: 2, report: { control: 1, scope: 'single', changes: [],
    checks: [{ example: 1, outcome: 'loss', before: [], after: [] }] } }],
  attempts: [attempt(first), {
    ...attempt(second, extra), hypothesis: { candidate: 1, examples: [1], cause: 'Leading zeros', prediction: 'Keep digits' },
    skills: [{ ...skill, files: { 'scripts/new.py': 'second' } }],
  }],
};

function render(changes: Partial<Run> = {}, summary = false) {
  return renderToStaticMarkup(createElement(summary ? VersionSummary : CustomizationVersions, {
    run: { ...run, ...changes }, onOpen() {}, onCase() {},
  }));
}

test('only public trials enter the matrix and retain the original one-based case numbers', () => {
  const { trials, versions } = versionGrid(run);
  assert.deepEqual(trials.map(trial => trial.number), [1, 3]);
  assert.equal(referenceRevision(run, 2), 1);
  const [baseline, left, right] = versions;
  assert.equal(cellStatus(first, baseline.results[0], left.results[0]), 'pass');
  assert.equal(cellStatus(first, left.results[0], right.results[0]), 'loss');
  assert.equal(cellStatus(extra, right.results[1], left.results[1]), 'missing');
  const pair = versionPair(first, left.results[0], right.results[0]);
  assert.equal(pair.original, first.candidate);
  assert.equal(pair.candidate, second.candidate);
  assert.doesNotMatch(JSON.stringify(pair), /baseline|hidden/);
  const html = render();
  for (const value of ['Revision history', 'Reference revision', 'Compared revision', '3. Letter',
    'Leading zeros', 'Keep digits', 'Regressed', 'Not tested', 'Selected', 'View diff']) assert.ok(html.includes(value), value);
  assert.doesNotMatch(html, /Private check|hidden answer/);
});

test('revision gains require the actual paired execution and exclude disputed and reused answers', () => {
  const row = { ...first, executionIds: { original: 'baseline', candidate: 'new' } };
  const record = { comparisons: [row], selectedAttempt: 1, evidenceReport, contrasts: [] };
  const compare = (candidate: Comparison, pairs: number[] = [1]) => render({ ...record, attempts: [attempt(candidate)],
    evidenceReport: { ...evidenceReport, pairedCases: pairs } });
  assert.match(compare(structuredClone(row)), /Fixed 1[^]*?Improved/);
  assert.doesNotMatch(compare(row, []), /Fixed 1|Improved/);
  assert.doesNotMatch(compare({ ...row, executionIds: { candidate: 'other' } }), /Fixed 1|Improved/);
  const disputed = { ...row, candidateVerdict: { ...row.candidateVerdict!, disputed: true as const } };
  assert.match(compare(disputed), /Insufficient evidence 1[^]*?Unresolved/);
  const reused = { ...row, reusedExecutions: { candidate: { executionId: 'prior', sourceRunId: 'old', reusedAt: 1, conditions: {} } } };
  assert.match(compare(reused), /Insufficient evidence 1[^]*?Reused answer/);
  assert.doesNotMatch(render({ attempts: [attempt(reused), attempt(second)] }), /Regressed/);
  const [base, next] = versionGrid({ ...run, ...record, attempts: [attempt(reused)] }).versions;
  assert.deepEqual(versionPair(row, base.results[0], next.results[0]).reusedExecutions?.candidate, reused.reusedExecutions.candidate);
});

test('the basis of a revision does not link to another task with the same case number', () => {
  assert.match(render(), /Based on[^]*?Case 1 ↗/);
  for (const old of [extra, { ...first, check: { ...first.check, expected: 'new' } }]) {
    const prior = attempt(old);
    assert.doesNotMatch(render({ attempts: [prior, run.attempts![1]] }), /Case 1 ↗/);
  }
  // A matrix can align legacy rows by content, but the first example cited
  // by a hypothesis still names the old first input, not the reordered one.
  const reordered = render({ attempts: [attempt(extra, first), run.attempts![1]] });
  assert.doesNotMatch(reordered, /Case 1 ↗/);
});

test('changed criteria, hidden rows and an unbound legacy answer never fill a missing trial', () => {
  const wrong = { ...first, check: { ...first.check, expected: 'different' } };
  const prior = { ...attempt(hidden, wrong), answer: first.candidate, verdict: first.candidateVerdict };
  const versions = versionGrid({ ...run, attempts: [prior, attempt(hidden, first)] }).versions;
  assert.equal(versions[1].results[0].answer, undefined);
  assert.equal(versions[2].results[0].answer, first.candidate);
  const value = versions[2].results[0];
  assert.equal(cellStatus(first, value, { ...value, verdict: second.candidateVerdict }), 'conflict');
  assert.equal(cellStatus(first, value, { ...value, disputed: true }), 'unresolved');
  assert.equal(cellStatus({ ...first, review: { status: 'revise', reason: 'Disputed' } }, value, value), 'unresolved');
  assert.equal(cellStatus(first, value, { ...value, error: 'Failed' }), 'error');
});

test('a direct replay uses the measured run responses while a historical attempt cannot borrow them', () => {
  const record: Run = { ...run, reuseSkill: true, variant: { remove: ['other'] }, attempts: [attempt()], selectedAttempt: 1,
    comparisons: [{ ...first, kind: 'ablation' }, hidden, extra] };
  const { trials, versions } = versionGrid(record);
  assert.equal(trials.length, 2);
  assert.equal(versions[1].results[0].answer, first.candidate);
  assert.equal(versions[1].results[1].answer, extra.candidate);
  assert.equal(changedFiles(record, versions[0], versions[1]), undefined);
  assert.match(render(record), /Full set/);
  assert.equal(versionGrid({ ...record, reuseSkill: false }).versions[1].results[0].answer, undefined);
});

test('component observations deduplicate reads per answer, distinguish failed calls and exclude private records', () => {
  const observed: Comparison = { ...first, candidate: { ...first.candidate!, skillReads: ['sort', 'sort', 'external'],
    executions: [
      { kind: 'python', component: 'sort', entry: 'scripts/main.py', status: 'failed' },
      { kind: 'python', component: 'sort', entry: 'scripts/main.py', status: 'unknown' },
      { kind: 'mcp', component: 'external', entry: 'query', status: 'succeeded' },
      { kind: 'mcp', component: 'external', entry: 'query', status: 'failed' },
      { kind: 'mcp', component: 'external', entry: 'query', status: 'unknown' },
      { kind: 'python', component: 'external', entry: 'scripts/main.py', status: 'succeeded' },
    ] } };
  const row = { ...attempt(observed, { ...observed, kind: 'validation' as const }),
    skills: [skill, { ...skill, name: 'external', kind: 'mcp' as const }] };
  const stats = versionUsage(versionGrid({ ...run, attempts: [row] }).versions[1]);
  assert.equal(stats.answered, 1);
  assert.deepEqual(stats.entries.map(({ reads, executions }) => ({ reads, executions })), [
    { reads: 1, executions: { script: { succeeded: 0, failed: 1, unknown: 1 } } },
    { reads: 1, executions: {
      mcp: { succeeded: 1, failed: 1, unknown: 1 }, script: { succeeded: 1, failed: 0, unknown: 0 },
    } },
  ]);
  const html = render({ attempts: [row], selectedAttempt: 1 });
  assert.match(html, /MCP calls[^]*?Succeeded × 1[^]*?Failed × 1[^]*?Unknown × 1[^]*?Script runs[^]*?Succeeded × 1/);
});

test('diffs distinguish removed, modified and empty new files without inventing the contents of a baseline', () => {
  const { versions } = versionGrid(run);
  const changed = { ...versions[2], attempt: { ...attempt(), skills: [{ ...skill, markdown: 'new', files: { 'empty': '' } }] } };
  assert.deepEqual(changedFiles(run, versions[1], changed), [
    { path: 'sort/SKILL.md', left: 'Route', right: 'new' },
    { path: 'sort/empty', left: undefined, right: '' },
    { path: 'sort/scripts/main.py', left: 'first', right: undefined },
  ]);
  assert.equal(changedFiles({ ...run, baselineId: 'prior' }, versions[0], changed), undefined);
});

test('binary changes show the size and hash of the original bytes', () => {
  const { versions } = versionGrid(run);
  const revision = (base64: string) => ({ ...versions[1], attempt: { ...attempt(), skills: [{
    ...skill, files: { 'assets/data.bin': base64 }, fileEncodings: { 'assets/data.bin': 'base64' as const },
  }] } });
  const [change] = changedFiles(run, revision('AA=='), revision('/w=='))!;
  assert.equal(change.path, 'sort/assets/data.bin');
  assert.equal(change.left, '1 B · SHA-256 6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
  assert.notEqual(change.left, change.right);
  assert.doesNotMatch(change.right!, /\/w==/);
});

test('single-version, retained, paused and pre-trial views never promote a working pointer to a final choice', () => {
  const single: Partial<Run> = { selectedAttempt: 1, attempts: [attempt(first, hidden)] };
  assert.doesNotMatch(render(single), /Reference revision|Compared revision/);
  assert.match(render(single, true), /Selected/);
  for (const stage of ['paused', 'failed', 'waiting', 'validating', 'cancelled', 'unchanged'] as const) {
    for (const summary of [true, false])
      assert.doesNotMatch(render({ ...single, stage }, summary), /Selected|Private check|hidden answer/);
  }
  assert.match(render({ stage: 'unchanged', attempts: [] }), /Only the starting version was assessed/);
  assert.doesNotMatch(render({ stage: 'unchanged' }), /Kept|Selected/);
  assert.match(render(), /Selected for evaluation/);
  assert.match(render({ stage: 'planning', attempts: [], comparisons: [] }), /No candidate revisions/);
  assert.equal(render({ attempts: [] }, true), '');
});

test('a submission reason belongs to the matching completed revision request only', () => {
  const finish = { tool: 'finish', startedAt: 0, summary: 'Submit', candidate: 2, outcome: 'done' as const };
  const html = render({ steps: [
    { ...finish, detail: 'Matches both trials' }, { ...finish, candidate: 1, detail: 'Other revision' },
    { ...finish, outcome: 'error', detail: 'Rejected request' },
  ] });
  assert.match(html, /Matches both trials/);
  assert.doesNotMatch(html, /Other revision|Rejected request/);
});

test('version comparison shows branch sources, refutations and measured operations without assuming missing trials passed', () => {
  const left = structuredClone(first), right = structuredClone(second);
  right.candidate!.service = { calls: [{ method: 'POST', path: '/draft', status: 422 }] };
  const html = render({ attempts: [attempt(left), { ...attempt(right, extra),
    lineage: { base: 1, components: [{ name: 'formatter', digest: 'abc', sourceDigest: 'abc', from: 1 }], removed: [] },
    lessons: [{ conclusion: 'refuted', conditions: 'Domestic orders', lesson: 'Routing still fails', at: 1,
      revision: 1, evidence: [{ example: 1, control: 1, outcome: 'loss' }] }],
  }] });
  assert.match(html, /formatter/);
  assert.match(html, /Domestic orders/);
  assert.match(html, /POST \/draft \/ 422/);
  assert.match(html, /Insufficient evidence|证据不足/);
  assert.doesNotMatch(html, /hidden answer/);
});

test('the revision comparison uses the validated grading version and withholds claims for mismatched scores', () => {
  const row = trial('Deliver a report', 'fixed', true);
  row.grading = { status: 'validated', version: 'r1', methods: [], checks: [] };
  row.originalVerdict!.version = 'r1';
  row.candidateVerdict!.version = 'r1';
  const compare = () => render({ selectedAttempt: 1, attempts: [attempt(row)], comparisons: [row], evidenceReport });
  assert.match(compare(), /Fixed 1/);
  row.candidateVerdict!.version = 'r2';
  assert.match(compare(), /Insufficient evidence 1/);
});

test('the tested revision shows environment requirements with the actual changes', () => {
  const html = render({ selectedAttempt: 1, attempts: [{ ...attempt(first), prerequisites: ['Python 3.12', 'Local font'] }] });
  assert.match(html, /Add sorting[^]*?Environment requirements[^]*?Python 3.12[^]*?Local font/);
});
