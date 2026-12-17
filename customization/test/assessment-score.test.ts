import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comparison, Verdict } from '../contract.ts'
import { effectiveStatus, findingStatus, score } from '../src/assessment-score.ts'
import { comparisonOutcome, metricPairs } from '../src/contrast-contract.ts'
import { independentRequirements, needsReplacement } from '../src/evidence-overlap.ts'
import { originalSummary, resultSummary } from '../src/decision.ts'
import type { Criterion, Finding } from '../src/evaluation/types.ts'

const metric = { name: 'distance', unit: 'm', direction: 'lower' } as const
const methods: Criterion[] = [
  { id: 'route', kind: 'text', requirement: 'address', expected: 'North' },
  { id: 'offset', kind: 'python', requirement: 'address', script: 'measure', metric },
  { id: 'lookedUp', kind: 'python', requirement: 'process', script: 'lookup', trace: true },
]

function sample(): Comparison {
  const verdict = (status: 'pass' | 'fail', value: number): Verdict => ({
    status,
    version: 'v1',
    reason: 'private',
    findings: [
      { id: 'route', requirement: 'address', status: 'pass', reason: 'private' },
      { id: 'offset', requirement: 'address', status, reason: 'private', metric: { ...metric, value } },
      { id: 'lookedUp', requirement: 'process', status: 'pass', reason: 'private' },
    ],
  })
  return {
    kind: 'validation',
    source: 'user',
    check: {
      label: 'location',
      prompt: 'input',
      purpose: 'private',
      expected: 'private',
      match: 'rubric',
      scoring: { criteria: structuredClone(methods) },
    },
    grading: {
      version: 'v1',
      explicit: true,
      methods: structuredClone(methods),
      status: 'validated',
      checks: [],
    },
    review: { status: 'accept', reason: 'checked', covers: ['address', 'process'] },
    original: { output: 'old', durationMs: 2, skillRead: false },
    candidate: { output: 'new', durationMs: 1, skillRead: true },
    originalVerdict: verdict('fail', 12),
    candidateVerdict: verdict('pass', 9),
  }
}

test('a conflict prevents adoption in every policy, without disclosing the input or the rule', () => {
  const row = sample()
  row.candidate!.output = row.original!.output
  assert.equal(comparisonOutcome(row), 'conflict')
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  assert.equal(effectiveStatus(row, 'candidate', 'process'), 'pass')
  assert.deepEqual(metricPairs(row), [])
  for (const summarize of [originalSummary, resultSummary]) {
    for (const policy of ['specified', 'independent', 'repair'] as const) {
      const result = summarize([row], policy)
      assert.equal(result.decision, 'review')
      assert.equal(result.passed, 0)
      assert.match(result.conclusion, /冲突/)
      assert.doesNotMatch(JSON.stringify(result), /private|address|input|offset/)
    }
  }
  // Two failures with different errors are also inconsistent.
  row.candidateVerdict!.findings![0].status = 'fail'
  row.candidateVerdict!.status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
  row.candidateVerdict = structuredClone(row.originalVerdict)
  row.candidateVerdict!.findings![1].metric!.value++
  assert.equal(comparisonOutcome(row), 'conflict')
})

test('execution-dependent checks see only the declared kind and status, including in Console snapshots', () => {
  const row = sample()
  row.original!.output = row.candidate!.output
  row.originalVerdict = structuredClone(row.candidateVerdict)
  row.originalVerdict!.status = row.originalVerdict!.findings![2].status = 'fail'
  row.original!.executions = [{ component: 'A', kind: 'python', entry: 'X', status: 'failed' }]
  row.candidate!.executions = [{ component: 'B', kind: 'python', entry: 'Y', status: 'succeeded' }]
  for (const view of [row, { ...row, check: { ...row.check, scoring: undefined } }]) {
    assert.equal(comparisonOutcome(view), 'gain')
    assert.equal(resultSummary([view]).decision, 'recommend')
    assert.equal(metricPairs(view)[0].delta, 0)
    view.candidate!.executions![0].status = 'failed'
    assert.equal(comparisonOutcome(view), 'conflict')
    assert.equal(effectiveStatus(view, 'candidate', 'address'), 'pass')
    assert.equal(metricPairs(view).length, 1)
    view.candidate!.executions![0].status = 'succeeded'
  }
  // The same trace difference cannot explain a conflicting text verdict.
  row.candidateVerdict!.findings![0].status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
})

test('only the file inspected by the criterion can explain a different outcome', () => {
  const row = sample()
  row.check.fileTask = { inputs: {}, outputs: { 'primary.txt': 'North', 'log.txt': 'OK' } }
  row.check.scoring!.criteria[0].path = row.grading!.methods[0].path = 'primary.txt'
  row.original!.artifacts = { 'primary.txt': 'North', 'log.txt': 'before' }
  row.candidate!.artifacts = { 'primary.txt': 'North', 'log.txt': 'after' }
  row.originalVerdict!.findings![0].status = 'fail'
  assert.equal(comparisonOutcome(row), 'conflict')
  row.original!.artifacts['primary.txt'] = 'South'
  assert.equal(comparisonOutcome(row), 'gain')
})

test('multiple named tests jointly verify a requirement and a missing or duplicated test cannot pass', () => {
  const row = sample()
  assert.equal(findingStatus(row.originalVerdict, 'address'), 'fail')
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'pass')
  assert.equal(resultSummary([row]).decision, 'recommend')
  const parts = row.candidateVerdict!.findings!
  const deleted = parts.shift()!
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  parts.push(deleted, deleted)
  assert.equal(effectiveStatus(row, 'candidate', 'address'), 'uncertain')
  parts.pop()
  assert.equal(score(row, row.candidateVerdict), 'pass')
  const omit = (f: Finding) => Object.assign(f, { outcome: 'not_applicable', status: 'uncertain' })
  omit(parts[0])
  assert.equal(resultSummary([row]).decision, 'review')
  assert.equal(comparisonOutcome(row), 'unresolved')
  omit(row.originalVerdict!.findings![1])
  assert.equal(comparisonOutcome(row), 'bothPass')
  assert.deepEqual(metricPairs(row), [])
  omit(parts[2])
  omit(row.originalVerdict!.findings![0])
  assert.equal(effectiveStatus(row, 'candidate', 'address'), undefined)
  assert.deepEqual(independentRequirements(row), ['process'])
})

test('failed controls, changed versions and pending reviews cannot authorize a decision or measurements', () => {
  const row = sample()
  for (const altered of [
    { ...row, grading: undefined },
    { ...row, grading: { ...row.grading!, status: 'error' } },
    { ...row, grading: { ...row.grading!, status: 'invalid' } },
    { ...row, grading: { ...row.grading!, version: 'different' } },
    { ...row, revisions: [{ at: 1, reason: 'questioned', status: 'unresolved' }] },
    { ...row, reassessment: { outcome: 'confirmed', reason: 'pending', pendingGrade: true } },
  ] satisfies Comparison[]) {
    assert.equal(resultSummary([altered]).decision, 'review')
    assert.equal(comparisonOutcome(altered), 'unresolved')
    assert.deepEqual(metricPairs(altered), [])
  }
  row.reassessment = { outcome: 'invalid', affected: ['address'], reason: 'wrong key', priorMeasurements: 2 }
  assert.equal(effectiveStatus(row, 'candidate', 'address'), undefined)
  assert.equal(effectiveStatus(row, 'candidate', 'process'), 'pass')
  assert.deepEqual(metricPairs(row), [])
  const other = sample()
  other.check.prompt = 'prior'
  const later = sample()
  later.check.prompt = 'later'
  assert.equal(needsReplacement([row, other], 'address', 'candidate'), true)
  assert.equal(needsReplacement([row, other, later], 'address', 'candidate'), false)
  assert.equal(needsReplacement([row, other, later], 'address', 'original'), true)
  later.original!.output = later.candidate!.output
  assert.equal(needsReplacement([row, other, later], 'address', 'candidate'), true)
})

test('an implicit grader can still produce an overall verdict, including older exact matches', () => {
  const row = sample()
  delete row.check.scoring
  delete row.grading!.explicit
  delete row.originalVerdict!.findings
  delete row.candidateVerdict!.findings
  assert.equal(comparisonOutcome(row), 'gain')
  row.candidate!.output = row.original!.output
  assert.equal(comparisonOutcome(row), 'conflict')
  assert.equal(resultSummary([row]).decision, 'review')
})

test('a changed grade for a repeated answer cannot be masked by a passing second candidate', () => {
  const a = sample(),
    b = sample()
  b.originalVerdict = structuredClone(a.candidateVerdict)
  b.candidate!.output = 'different'
  const summary = resultSummary([a, b], 'specified')
  assert.equal(summary.decision, 'review')
  assert.equal(summary.passed, 0)
  assert.match(summary.conclusion, /冲突/)
  b.grading!.version = b.originalVerdict!.version = b.candidateVerdict!.version = 'new'
  assert.equal(resultSummary([a, b], 'specified').decision, 'recommend')
})

test('a file manifest is graded independently of response text and the checks on delivered contents', () => {
  const row = sample()
  row.check.fileTask = { inputs: {}, outputs: { 'a.txt': 'A' } }
  row.original!.artifacts = row.candidate!.artifacts = { 'a.txt': 'A' }
  row.originalVerdict = structuredClone(row.candidateVerdict)
  row.originalVerdict!.status = 'fail'
  const item = { id: '@delivery', requirement: '交付文件清单', kind: 'files' } as const
  row.grading!.methods.push(item)
  row.originalVerdict!.findings!.push({ ...item, status: 'fail', reason: 'extra file' })
  row.candidateVerdict!.findings!.push({ ...item, status: 'pass', reason: 'complete' })
  assert.equal(comparisonOutcome(row), 'conflict')
  row.original!.extraArtifactCount = 1
  assert.equal(comparisonOutcome(row), 'gain')
  row.candidate!.extraArtifactCount = 1
  row.candidateVerdict!.findings!.at(-1)!.status = 'fail'
  assert.equal(effectiveStatus(row, 'candidate'), 'fail')
  assert.equal(resultSummary([row], 'specified').decision, 'review')
})
