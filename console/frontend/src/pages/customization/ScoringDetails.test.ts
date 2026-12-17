import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { runnerImport, type Plugin } from 'vite';
import type { Comparison } from '../../../../../customization/contract';
import type { Finding, GradingRecord, ScoringPlan } from '../../../../../customization/src/evaluation/types';

const plugins: Plugin[] = [{
  name: 'scoring-ssr',
  load(id) {
    if (id.endsWith('/core/preferences.tsx')) return 'export const useI18n = () => ({ language: "en", t: en => en });';
  },
}];
const { module: { ScoringDetails, FindingMeasurement } } = await runnerImport<typeof import('./ScoringDetails')>(
  fileURLToPath(new URL('./ScoringDetails.tsx', import.meta.url)), { plugins },
);
const { module: { Grade } } = await runnerImport<typeof import('./EvaluationDetails')>(
  fileURLToPath(new URL('./EvaluationDetails.tsx', import.meta.url)), { plugins },
);

const grading: GradingRecord = {
  version: 'scorer-v2', status: 'validated',
  methods: [
    { id: 'A', kind: 'python', requirement: 'Preserve rows', trace: true },
    { id: 'B', kind: 'model', requirement: 'Explain the result' },
    { id: 'C', kind: 'csv', requirement: 'Retain identifiers', path: 'report.csv' },
  ],
  checks: [
    { name: 'Missing row', expected: { A: 'fail', B: 'uncertain' }, actual: { A: 'fail', B: 'uncertain' }, expectedValues: { A: 0 }, actualValues: { A: 0 }, passed: true },
  ],
};
const scoring: ScoringPlan = {
  criteria: [
    { id: 'A', requirement: 'Count rows', kind: 'python', script: 'PRIVATE script', params: { input: 'PRIVATE argument' } },
    { id: 'C', requirement: 'Check output', kind: 'text', expected: 'PRIVATE expected' },
  ],
  scripts: { 'PRIVATE script': 'PRIVATE source' },
  tests: [{ name: 'PRIVATE sample', output: 'PRIVATE reply', artifacts: { file: 'PRIVATE file' }, expected: { A: 'pass' } }],
};
const row: Comparison = {
  kind: 'validation', source: 'agent', grading,
  check: { label: 'Rows', prompt: 'Count', purpose: 'Verify', expected: 'Current expected', match: 'rubric', scoring },
  review: { status: 'accept', reason: 'OK', controls: scoring.tests },
};
const item: Finding = { status: 'pass', requirement: 'Count rows', reason: 'Correct' };

function render(value: Comparison) {
  return renderToStaticMarkup(createElement(ScoringDetails, { row: value, labels: ['Baseline', 'Candidate'], Grade }));
}

function measurement(fields: Partial<Finding>) {
  return renderToStaticMarkup(createElement(FindingMeasurement, { item: { ...item, ...fields } }));
}

test('the report uses recorded methods and control outcomes without serializing the underlying samples', () => {
  const html = render(row);
  for (const label of ['Scoring methods 3', 'Method validated', 'scorer-v2', 'Python check', 'report.csv',
    'Includes execution records', 'Preserve rows', 'Model review', 'Validation checks passed 1/1', 'Missing row',
    'Expected Fail', 'Actual Fail', 'Expected value 0 / Measured value 0', 'Expected Unverified', 'Actual Unverified']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /PRIVATE|Count rows|Regrading history/);
  const planOnly = render({ ...row, grading: undefined });
  assert.match(planOnly, /No validation record/);
  assert.match(planOnly, /Count rows/);
  assert.doesNotMatch(planOnly, /PRIVATE|Method validated|Validation checks passed/);
  assert.equal(render({ ...row, grading: undefined, check: { ...row.check, scoring: undefined } }), '');
});

test('check counts use recorded validation results and distinguish missing outcomes', () => {
  const invalid: GradingRecord = {
    ...grading, status: 'invalid', reason: 'Validation rejected',
    checks: [
      ...grading.checks,
      { name: 'Numeric control', expected: { A: 'pass' }, actual: { A: 'pass' }, passed: false, reason: 'Wrong value' },
      { name: 'Incomplete', expected: { A: 'not_applicable' }, actual: { B: 'clarify' }, passed: false },
    ],
  };
  const html = render({ ...row, grading: invalid });
  for (const label of ['Invalid method', 'Validation rejected', 'Validation checks passed 1/3', 'Wrong value',
    'Expected Not applicable', 'Actual Not recorded', 'Expected Not recorded', 'Actual Needs clarification'])
    assert.ok(html.includes(label), label);
  const error = render({ ...row, grading: { ...grading, status: 'error', checks: [] } });
  assert.match(error, /Validation error/);
  assert.doesNotMatch(error, /Invalid method|Validation checks passed|Method validated/);
});

test('criteria sharing a requirement cite their own reference by ID, never by wording or list position', () => {
  const criterion = { requirement: 'Preserve identifiers', kind: 'model' as const };
  const evidence = { source: 'expected' as const, lines: [1] };
  const findings = ['format', 'order', 'removed'].map(id => ({ ...item, ...criterion, id, evidence }));
  const html = render({ ...row, revisions: [{
    at: 1000, reason: 'Recheck identifiers',
    scoring: { criteria: [
      { ...criterion, id: 'order', expected: 'Keep row order' },
      { ...criterion, id: 'format', expected: 'Keep leading zeros' },
      { ...criterion, id: 'extra', expected: 'PRIVATE uncited reference' },
    ] },
    candidate: { status: 'uncertain', reason: 'Disputed', findings },
  }] });
  assert.match(html, />format<[^]*?>Keep leading zeros<[^]*?>order<[^]*?>Keep row order<[^]*?>removed<[^]*?Line unavailable/);
  assert.doesNotMatch(html, /PRIVATE|Current expected/);
});

test('measurements retain zero, units, direction and safely rendered observations', () => {
  const html = measurement({ id: 'A', kind: 'csv', path: 'report.csv', observation: '<input> inspected',
    metric: { name: 'Error', value: 0, direction: 'lower', unit: 'rows' } });
  assert.match(html, /CSV fields.*report\.csv.*Error.*0 rows.*Lower is better.*&lt;input&gt; inspected/);
  assert.match(measurement({ metric: { name: 'Recall', value: 0.1234567, direction: 'higher', unit: 'fraction' } }),
    /0\.1234567 fraction.*Higher is better/);
  for (const [outcome, label] of [['error', 'Scoring error'], ['clarify', 'Needs clarification'],
    ['not_applicable', 'Not applicable']] as const) {
    assert.ok(measurement({ outcome, status: 'uncertain' }).includes(label));
  }
  assert.equal(measurement({}), '');
});

test('a review links each prior grade to its own answer and the cited criterion in that revision', () => {
  const before: ScoringPlan = {
    ...scoring, criteria: [
      ...scoring.criteria, { id: 'B', requirement: 'Explain the result', kind: 'model', expected: 'not cited\n  prior rule  ' },
    ],
  };
  const html = render({
    ...row,
    original: { output: 'first baseline\nsecond baseline', durationMs: 1, skillRead: false },
    candidate: { output: 'first candidate\nsecond candidate', durationMs: 2, skillRead: true },
    revisions: [{
      at: 1000, status: 'applied', reason: 'Corrected the row count', version: grading.version, affected: ['Preserve rows'],
      dispute: { kind: 'program', reason: 'The header was counted', criterion: 'A', inputLines: [1, 3] },
      basis: 'Confirmed with the file format', pendingScript: { id: 'A', code: 'PRIVATE replacement' },
      scoring: before, grading: { ...grading, version: 'scorer-v1' },
      original: { status: 'fail', reason: 'Wrong rows', evidence: { source: 'answer', lines: [2] } },
      candidate: { status: 'uncertain', reason: 'Check rule', evidence: { source: 'answer', lines: [1] },
        findings: [{ ...item, id: 'B', status: 'uncertain', evidence: { source: 'expected', lines: [2] } }] },
    }],
  });
  for (const label of ['Regrading history 1', 'Regraded', 'Scoring program disputed', 'The header was counted',
    'Input lines 1, 3', 'Confirmed with the file format', 'Affected requirements Preserve rows', 'Version after review',
    'Before review', 'scorer-v1', 'Wrong rows', 'Check rule', '  prior rule  ']) assert.ok(html.includes(label), label);
  assert.match(html, /Baseline[^]*?>second baseline<\/code>[^]*?Candidate[^]*?>first candidate<\/code>/);
  assert.doesNotMatch(html, /PRIVATE|not cited|first baseline|second candidate|Current expected/);
});

test('unresolved and upheld reviews remain distinct, without substituting a newer plan for missing evidence', () => {
  const prior = { status: 'uncertain' as const, reason: 'Disputed', findings: [
    { ...item, id: 'B', evidence: { source: 'expected' as const, lines: [1] } },
  ] };
  const html = render({ ...row, revisions: [
    { at: 1000, status: 'upheld', reason: 'Correct as graded', candidate: prior },
    { at: 2000, status: 'unresolved', reason: 'Unknown', scoring, original: prior },
  ] });
  assert.match(html, /Review 1[^]*?Original grade upheld[^]*?Current expected/);
  assert.match(html, /Review 2[^]*?Unresolved dispute[^]*?Line unavailable/);
  assert.doesNotMatch(html, /PRIVATE|Regraded/);
});
