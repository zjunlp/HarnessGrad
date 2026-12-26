import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Attempt, Comparison, Run, Verdict } from '../../../../../customization/contract';
import { contrastCases, revisionScores, trialScores, type Contrast } from './contrastView.ts';

const check: Comparison['check'] = {
  label: 'Route', purpose: 'Sort', prompt: 'Parcel', expected: 'B', match: 'exact',
};
function trial(output: string, status: Verdict['status'], changes?: Partial<Comparison>): Comparison {
  return {
    kind: 'development', source: 'user', check,
    original: { output: 'baseline', durationMs: 10, skillRead: false },
    originalVerdict: { status: 'fail', reason: 'baseline grade' },
    candidate: { output, durationMs: 20, skillRead: true },
    candidateVerdict: { status, reason: output + ' grade' },
    ...changes,
  };
}
function attempt(...comparisons: Comparison[]): Attempt {
  return { comparisons, skills: [], changes: [], reason: 'Route' };
}
const one = trial('version one', 'pass');
const two = trial('version two', 'fail');
const hidden = trial('withheld', 'pass', { kind: 'validation' });
const run: Run = {
  id: 'run', title: 'Trial', stage: 'ready', planner: 'fixture', actor: 'fixture', mode: 'offline',
  createdAt: 0, updatedAt: 0, harnessVersion: 'fixture', goal: 'Task', activities: [],
  comparisons: [trial('selected version', 'pass'), hidden], attempts: [attempt(one), attempt(two)],
};
const contrast: Contrast = {
  candidate: 2, report: {
    control: 1, changes: [{ name: 'route', action: 'remove', parts: [] }],
    checks: [{ example: 1, outcome: 'loss', before: ['route'], after: [], beforeMs: 20, afterMs: 20 }],
  },
};

test('a session comparison pairs the two revisions and keeps both original answers out of the evidence', () => {
  const [pair] = contrastCases({ ...run, attempts: [attempt(hidden, one), attempt(two)] }, contrast);
  assert.equal(pair.comparison.original, one.candidate);
  assert.equal(pair.comparison.originalVerdict, one.candidateVerdict);
  assert.equal(pair.comparison.candidate, two.candidate);
  assert.equal(pair.comparison.candidateVerdict, two.candidateVerdict);
  assert.equal(pair.outcome, 'loss');
  assert.doesNotMatch(JSON.stringify(pair), /baseline|selected version|withheld/);
});

test('a matching label or a withheld answer cannot fill a public probe or substitute for changed scoring rules', () => {
  const other = trial('wrong case', 'pass', { check: { ...check, expected: 'different' } });
  for (const control of [attempt(hidden), attempt(other), attempt(other, one, one), attempt()]) {
    const [pair] = contrastCases({ ...run, attempts: [control, attempt(two)] }, contrast);
    assert.equal(pair.outcome, 'unresolved');
    assert.equal(pair.beforeMs, undefined);
    assert.deepEqual(pair.before, []);
    assert.equal(pair.comparison.original, undefined);
    assert.equal(pair.comparison.candidate, two.candidate);
    assert.doesNotMatch(JSON.stringify(pair), /baseline|wrong case|withheld/);
  }
});

test('a matching observe-only version cannot contribute a submission, timing or grade to an open trial', () => {
  const privateAnswer = { ...one, observeOnly: true as const };
  for (const before of [attempt(privateAnswer), attempt(hidden, privateAnswer)]) {
    const [pair] = contrastCases({ ...run, attempts: [before, attempt(two)] }, contrast);
    assert.equal(pair.comparison.original, undefined);
    assert.equal(pair.beforeMs, undefined);
    assert.equal(pair.outcome, 'unresolved');
    assert.deepEqual(pair.before, []);
    assert.equal(revisionScores(run, before).missing, 1);
  }
  const current = { ...run, comparisons: [privateAnswer, two] };
  assert.deepEqual(revisionScores(current, attempt(one, two)),
    { passed: 0, failed: 1, missing: 0, unresolved: 0, excluded: 0 });
});

test('file task equality includes the full expected outputs, independent of key order', () => {
  const expected = { ...check, fileTask: { inputs: {}, outputs: { a: '1', b: '2' } } };
  const current = { ...run, comparisons: [{ ...one, check: expected }] };
  for (const value of ['1', 'changed']) {
    const prior = { ...one, check: { ...check, fileTask: { inputs: {}, outputs: { b: '2', a: value } } } };
    const result = contrastCases({ ...current, attempts: [attempt(prior), attempt({ ...two, check: expected })] }, contrast);
    assert.equal(result[0].outcome, value === '1' ? 'loss' : 'unresolved');
  }
});

test('projected trials with different grading versions never substitute for one another', () => {
  const grading = { version: 'current', status: 'validated' as const, checks: [], methods: [] };
  const left = { ...one, grading: { ...grading, version: 'prior' } };
  const right = { ...two, grading };
  const [pair] = contrastCases({ ...run, comparisons: [right], attempts: [attempt(left), attempt(right)] }, contrast);
  assert.equal(pair.comparison.original, undefined);
  assert.equal(pair.outcome, 'unresolved');
  assert.deepEqual(pair.metrics, []);
});

test('same textual answer with contradictory grades stays unresolved even in an older report', () => {
  const [row] = contrastCases({ ...run, attempts: [attempt(one), attempt({ ...two, candidate: one.candidate })] }, contrast);
  assert.ok(row.scoringConflict);
  assert.equal(row.outcome, 'unresolved');
});

test('hidden or absent replay rows cannot contribute outcomes, repeat counts or case labels', () => {
  const item = contrast.report.checks[0];
  const replay = { candidate: 1, report: { ...contrast.report, control: 0,
    checks: [item, { ...item, example: 2 }, { ...item, example: 3 }] } };
  for (const stage of ['paused', 'failed', 'cancelled', 'validating', 'packaging'] as const) {
    const visible = contrastCases({ ...run, stage }, replay);
    assert.deepEqual(visible.map(row => row.example), [1]);
    assert.doesNotMatch(JSON.stringify(visible), /withheld/);
  }
  assert.deepEqual(contrastCases(run, replay).map(row => row.example), [1, 2]);
});

test('revision counts keep missing, disputed, erroneous and withheld trials separate from measured results', () => {
  const second = { ...one, check: { ...check, prompt: 'New probe' } };
  assert.deepEqual(revisionScores({ ...run, comparisons: [one, second, hidden] }, attempt(one, hidden)),
    { passed: 1, failed: 0, missing: 1, unresolved: 0, excluded: 0 });
  assert.deepEqual(revisionScores({ ...run, comparisons: [one, one] }, attempt(one)),
    { passed: 1, failed: 0, missing: 1, unresolved: 0, excluded: 0 });
  assert.deepEqual(trialScores([one, two, undefined, trial('unknown', 'uncertain'), { ...one, error: 'stopped' },
    trial('baseline', 'pass'), { ...one, review: { status: 'revise', reason: 'incomplete' } }]),
    { passed: 1, failed: 1, missing: 1, unresolved: 4, excluded: 0 });
});
