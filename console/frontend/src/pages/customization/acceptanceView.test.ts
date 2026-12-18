import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Comparison, Run, Stage } from '../../../../../customization/contract';
import type { AcceptanceCondition, AcceptanceProof } from '../../../../../customization/src/acceptance-contract';

const { groupEvidence, evidenceScope } =
  await import(new URL('./acceptanceView.ts', import.meta.url).href) as typeof import('./acceptanceView');
const { visibleCases, caseId } =
  await import(new URL('./caseLinks.ts', import.meta.url).href) as typeof import('./caseLinks');

test('requirements, conditions and evidence keep separate counts, including a partially verified requirement', () => {
  const common = { requirement: 'Keep all records', description: 'Preserve duplicates', method: 'Compare row counts' };
  const conditions: AcceptanceCondition[] = [
    { ...common, id: '1', status: 'passed', proofIds: ['example'] },
    { ...common, id: '2', status: 'failed', description: 'Keep original order' },
    { ...common, id: '3', status: 'missing', description: 'Preserve empty fields' },
    { ...common, id: '4', status: 'error', requirement: 'Run offline' },
    { ...common, id: '5', status: 'unverified', requirement: 'Run offline' },
    { ...common, id: '6', status: 'clarify', requirement: 'Run offline' },
    { ...common, id: '7', status: 'not_applicable', requirement: 'Run offline', kind: 'artifact', artifactScope: 'new' },
  ];
  const proof: AcceptanceProof = {
    id: 'example', at: 1, kind: 'comparison', status: 'pass', summary: 'Example', comparison: 2, conditionIds: ['1', '2'],
  };
  const { requirements, other, ...counts } = groupEvidence({
    conditions, proofs: [
      proof, { ...proof, id: '1', conditionIds: [] }, { ...proof, id: 'additional', conditionIds: ['2'] },
    ],
  });
  assert.deepEqual(counts, { applicable: 6, excluded: 1, passed: 1, failed: 1, unresolved: 4 });
  assert.deepEqual([...requirements.keys()], ['Keep all records', 'Run offline']);
  assert.deepEqual(requirements.get(common.requirement)?.map(row => row.proofs.map(p => p.id)),
    [['example'], ['example', 'additional'], []]);
  assert.deepEqual(other.map(p => p.id), ['1']);
  assert.deepEqual(groupEvidence({ conditions: [], proofs: [] }).requirements.size, 0);
});

test('a reviewer can cite a case without the case author assigning a condition', () => {
  const condition: AcceptanceCondition = {
    id: '1', requirement: 'Sort', description: 'Retain duplicates', method: 'Compare rows', status: 'passed', proofIds: ['2'],
  };
  const proof: AcceptanceProof = {
    id: '2', at: 1, kind: 'comparison', summary: 'Sample', status: 'pass', comparison: 1, conditionIds: [],
  };
  const result = groupEvidence({ conditions: [condition], proofs: [proof] });
  assert.deepEqual(result.requirements.get('Sort'), [{ condition, proofs: [proof] }]);
  assert.deepEqual(result.other, []);
});

test('independent task links use reported coverage, including checks of the answer, regardless of novelty', () => {
  const row: Comparison = {
    kind: 'validation', source: 'user',
    check: { label: 'Parcel', prompt: 'Cold,Returned', expected: 'C,R', match: 'exact', purpose: 'Sort' },
    review: { status: 'accept', reason: 'Previously tested rules', covers: ['Sort（Cold）'], novelCoverage: [] },
  };
  const coverage: Run['coverage'] = [
    { requirement: 'Sort', source: 'goal', status: 'passed', checks: [2], independent: [2] },
    { requirement: 'Order', source: 'goal', status: 'passed', checks: [2], independent: [2] },
    { requirement: 'Format', source: 'goal', status: 'unverified', checks: [2], independent: [] },
  ];
  assert.equal(evidenceScope(row, 2, coverage), 'independent');
  assert.equal(evidenceScope(row, 2, coverage, 'Sort'), 'independent');
  assert.equal(evidenceScope(row, 2, coverage, 'Order'), 'independent');
  assert.equal(evidenceScope(row, 2, coverage, 'Format'), 'other');
  assert.equal(evidenceScope({ ...row, source: 'history' }, 2, coverage), 'replay');
  assert.equal(evidenceScope({ ...row, kind: 'development' }, 2, coverage), 'public');
  assert.equal(evidenceScope({ ...row, review: { status: 'overlap', reason: 'Repeated input' } }, 2, coverage), 'replay');
  const novel = { ...row, review: { ...row.review!, novelCoverage: ['Sort（Cold）'] } };
  assert.equal(evidenceScope(novel, 1, coverage, 'Sort'), 'other');
  assert.equal(evidenceScope(novel, 2, undefined), 'other');
});

test('unreleased validation cases stay hidden, including replays, without renumbering links', () => {
  const row: Comparison = {
    kind: 'development', source: 'user',
    check: { label: 'Sample', prompt: 'ABC', expected: 'CBA', match: 'exact', purpose: 'Reverse' },
  };
  const held: Comparison = { ...row, kind: 'validation', check: { ...row.check, expected: 'private' } };
  const rows: Comparison[] = [row, held, { ...held, source: 'history' }, { ...row, kind: 'regression', source: 'history' }];
  const hidden: Stage[] = ['validating', 'improving', 'packaging', 'pausing', 'paused', 'failed', 'cancelled', 'waiting'];
  for (const stage of hidden) {
    const visible = visibleCases(stage, rows);
    assert.deepEqual(visible.map(item => item.number), [1, 4]);
    assert.doesNotMatch(JSON.stringify(visible), /private/);
  }
  for (const stage of ['ready', 'unchanged'] as const) {
    assert.deepEqual(visibleCases(stage, rows).map(item => item.row), rows);
  }
  assert.equal(caseId(2), 'customization-case-2');
  assert.equal(caseId(2, 1), 'customization-round-1-case-2');
  assert.notEqual(caseId(2, 1), caseId(2, 2));
});
